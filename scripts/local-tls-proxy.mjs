// Local HTTPS/WSS reverse proxy in front of the `kind` session gateway
// (127.0.0.1:8443 -> 127.0.0.1:8080) using a locally trusted mkcert wildcard
// certificate for `app.lab.localhost` and `*.lab.localhost`.
//
// Using HTTPS on `*.lab.localhost:8443` satisfies:
// - RFC 6265bis same-site cookies (`app.lab.localhost` and `ws-*/pv-*.lab.localhost`
//   share the real 2-label registrable domain `lab.localhost`)
// - ADR 0004 cross-origin preview isolation + production `__Host-llp` `Secure` cookies
// - Amazon Cognito HTTPS callback/logout URL requirements

import { spawn } from "node:child_process";
import { access, chmod, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join, resolve } from "node:path";
import { proxyHttp, proxyUpgrade } from "../runner/shared/proxy.mjs";
import { projectRoot } from "./scenario-catalog.mjs";

export const LOCAL_TLS_CERT_DIR = resolve(projectRoot, "build/sandbox/tls");
export const LOCAL_TLS_HOSTS = ["app.lab.localhost", "*.lab.localhost"];
export const DEFAULT_LOCAL_TLS_PORT = 8443;
export const DEFAULT_GATEWAY_PORT = 8080;
export const DEFAULT_PROXY_TIMEOUT_MS = 630_000;

function runCmd(command, args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function ensureLocalTlsCert({
  certDir = LOCAL_TLS_CERT_DIR,
  hosts = LOCAL_TLS_HOSTS,
  exec = runCmd,
  exists = fileExists,
} = {}) {
  let caRootResult;
  try {
    caRootResult = await exec("mkcert", ["-CAROOT"]);
  } catch {
    caRootResult = null;
  }
  if (!caRootResult || caRootResult.code !== 0) {
    throw new Error(
      [
        "[local-tls] mkcert is required to serve https://app.lab.localhost:8443 locally.",
        "Install and trust the local CA once:",
        "  brew install mkcert && mkcert -install",
        "Or run Vite directly without local kind sessions:",
        "  npm run sandbox:dev -- --skip-cluster",
      ].join("\n"),
    );
  }

  const caRoot = caRootResult.stdout.trim();
  const rootCaPath = caRoot ? join(caRoot, "rootCA.pem") : "";
  if (!caRoot || !(await exists(rootCaPath))) {
    throw new Error(
      [
        `[local-tls] mkcert local CA is not installed yet (${rootCaPath || "rootCA.pem"} not found).`,
        "Run once to trust local HTTPS certificates:",
        "  mkcert -install",
        "Or run Vite directly without local kind sessions:",
        "  npm run sandbox:dev -- --skip-cluster",
      ].join("\n"),
    );
  }

  const certPath = join(certDir, "lab.localhost.pem");
  const keyPath = join(certDir, "lab.localhost-key.pem");
  if ((await exists(certPath)) && (await exists(keyPath))) {
    return { certPath, keyPath, reused: true };
  }

  await mkdir(certDir, { recursive: true, mode: 0o700 });
  const gen = await exec("mkcert", ["-cert-file", certPath, "-key-file", keyPath, ...hosts]);
  if (gen.code !== 0) {
    throw new Error(`[local-tls] mkcert failed (exit ${gen.code}): ${(gen.stderr || gen.stdout).trim()}`);
  }
  await chmod(keyPath, 0o600).catch(() => {});
  return { certPath, keyPath, reused: false };
}

function preserveHostHeader(req) {
  return (headers) => {
    if (req.headers.host) headers.host = req.headers.host;
    return headers;
  };
}

export async function startLocalTlsProxy({
  cert,
  key,
  certPath,
  keyPath,
  listenHost = "127.0.0.1",
  listenPort = DEFAULT_LOCAL_TLS_PORT,
  targetHost = "127.0.0.1",
  targetPort = DEFAULT_GATEWAY_PORT,
  timeoutMs = DEFAULT_PROXY_TIMEOUT_MS,
} = {}) {
  const certPem = cert ?? (certPath ? await readFile(certPath) : null);
  const keyPem = key ?? (keyPath ? await readFile(keyPath) : null);
  if (!certPem || !keyPem) {
    throw new Error("[local-tls] cert/key (or certPath/keyPath) are required");
  }

  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    proxyHttp(req, res, {
      host: targetHost,
      port: targetPort,
      timeoutMs,
      rewriteRequestHeaders: preserveHostHeader(req),
    });
  });

  server.headersTimeout = 30_000;
  server.requestTimeout = Math.max(timeoutMs + 15_000, 645_000);

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    proxyUpgrade(req, socket, head, {
      host: targetHost,
      port: targetPort,
      rewriteRequestHeaders: preserveHostHeader(req),
    });
  });

  server.on("clientError", (error, socket) => {
    if (error.code === "ECONNRESET" || !socket.writable) return socket.destroy();
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") {
        rejectListen(
          new Error(
            `[local-tls] ${listenHost}:${listenPort} is already in use; stop the conflicting process and retry`,
          ),
        );
      } else {
        rejectListen(error);
      }
    });
    server.listen(listenPort, listenHost, () => resolveListen());
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : listenPort;

  let closing = null;
  function close() {
    if (closing) return closing;
    closing = new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
    return closing;
  }

  return { server, host: listenHost, port: actualPort, close };
}
