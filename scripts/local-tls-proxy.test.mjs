import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect as tlsConnect } from "node:tls";
import { ensureLocalTlsCert, startLocalTlsProxy } from "./local-tls-proxy.mjs";

async function generateEphemeralCert() {
  const dir = await mkdtemp(join(tmpdir(), "llp-tls-test-"));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=app.lab.localhost",
    ],
    { stdio: "ignore" },
  );
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  return { dir, certPath, keyPath, cert, key };
}

test("startLocalTlsProxy proxies HTTPS HTTP requests and preserves Host and Secure cookies", async (t) => {
  const { dir, certPath, keyPath, cert } = await generateEphemeralCert();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seen = [];
  const upstream = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "__Host-llp=grant.ver; Path=/; HttpOnly; SameSite=Lax; Secure",
      });
      res.end(JSON.stringify({ echoedHost: req.headers.host }));
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  const proxy = await startLocalTlsProxy({
    certPath,
    keyPath,
    listenHost: "127.0.0.1",
    listenPort: 0,
    targetHost: "127.0.0.1",
    targetPort: upstreamPort,
  });
  t.after(() => proxy.close());

  const response = await new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: proxy.port,
        method: "POST",
        path: "/__llp/bootstrap?check=1",
        ca: cert,
        checkServerIdentity: () => undefined,
        headers: {
          host: "ws-abc12345678901234567.lab.localhost:8443",
          "content-type": "application/json",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ code: "one-time" }));
  });

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    echoedHost: "ws-abc12345678901234567.lab.localhost:8443",
  });
  assert.deepEqual(response.headers["set-cookie"], [
    "__Host-llp=grant.ver; Path=/; HttpOnly; SameSite=Lax; Secure",
  ]);
  assert.deepEqual(seen, [
    {
      method: "POST",
      url: "/__llp/bootstrap?check=1",
      host: "ws-abc12345678901234567.lab.localhost:8443",
      body: JSON.stringify({ code: "one-time" }),
    },
  ]);
});

test("startLocalTlsProxy proxies WSS WebSocket upgrades preserving Host header", async (t) => {
  const { dir, cert, key } = await generateEphemeralCert();
  t.after(() => rm(dir, { recursive: true, force: true }));

  let upgradeSeen = null;
  const upstream = createHttpServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  upstream.on("upgrade", (req, socket) => {
    upgradeSeen = {
      url: req.url,
      host: req.headers.host,
      upgrade: req.headers.upgrade,
      cookie: req.headers.cookie,
    };
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Accept: dummy-accept",
        "",
        "",
      ].join("\r\n"),
    );
    socket.on("data", (chunk) => {
      socket.write(`echo:${chunk.toString("utf8")}`);
      socket.end();
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  const proxy = await startLocalTlsProxy({
    cert,
    key,
    listenHost: "127.0.0.1",
    listenPort: 0,
    targetHost: "127.0.0.1",
    targetPort: upstreamPort,
  });
  t.after(() => proxy.close());

  const transcript = await new Promise((resolve, reject) => {
    const tlsSocket = tlsConnect(
      {
        host: "127.0.0.1",
        port: proxy.port,
        ca: cert,
        checkServerIdentity: () => undefined,
      },
      () => {
        tlsSocket.write(
          [
            "GET /pty?id=term1 HTTP/1.1",
            "Host: ws-abc12345678901234567.lab.localhost:8443",
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "Cookie: __Host-llp=grant.ver",
            "",
            "",
          ].join("\r\n"),
        );
      },
    );

    let received = "";
    let sentPayload = false;
    tlsSocket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (!sentPayload && received.includes("\r\n\r\n")) {
        sentPayload = true;
        tlsSocket.write("ping-over-wss");
      }
    });
    tlsSocket.on("end", () => resolve(received));
    tlsSocket.on("error", reject);
  });

  assert.match(transcript, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.match(transcript, /echo:ping-over-wss/);
  assert.deepEqual(upgradeSeen, {
    url: "/pty?id=term1",
    host: "ws-abc12345678901234567.lab.localhost:8443",
    upgrade: "websocket",
    cookie: "__Host-llp=grant.ver",
  });
});

test("ensureLocalTlsCert gives actionable errors when mkcert or rootCA is missing, generates once, and reuses", async (t) => {
  const certDir = await mkdtemp(join(tmpdir(), "llp-mkcert-test-"));
  t.after(() => rm(certDir, { recursive: true, force: true }));

  // Missing mkcert binary
  await assert.rejects(
    ensureLocalTlsCert({
      certDir,
      exec: async () => {
        throw Object.assign(new Error("spawn mkcert ENOENT"), { code: "ENOENT" });
      },
    }),
    /brew install mkcert && mkcert -install/,
  );

  // mkcert installed, but rootCA.pem not installed yet
  await assert.rejects(
    ensureLocalTlsCert({
      certDir,
      exec: async () => ({ code: 0, stdout: "/fake/caroot\n", stderr: "" }),
      exists: async () => false,
    }),
    /mkcert -install/,
  );

  // Generates new cert when missing
  const calls = [];
  const generated = await ensureLocalTlsCert({
    certDir,
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      if (args[0] === "-CAROOT") return { code: 0, stdout: "/fake/caroot\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    exists: async (path) => path === "/fake/caroot/rootCA.pem",
  });
  assert.equal(generated.reused, false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [
    "mkcert",
    [
      "-cert-file",
      join(certDir, "lab.localhost.pem"),
      "-key-file",
      join(certDir, "lab.localhost-key.pem"),
      "app.lab.localhost",
      "*.lab.localhost",
    ],
  ]);

  // Reuses existing cert without invoking mkcert generation again
  const reuseCalls = [];
  const reused = await ensureLocalTlsCert({
    certDir,
    exec: async (cmd, args) => {
      reuseCalls.push([cmd, args]);
      return { code: 0, stdout: "/fake/caroot\n", stderr: "" };
    },
    exists: async () => true,
  });
  assert.equal(reused.reused, true);
  assert.equal(reuseCalls.length, 1);
});
