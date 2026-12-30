// End-to-end local development against a branch-linked AWS serverless sandbox:
//   - ensures a locally trusted mkcert wildcard TLS certificate exists for *.lab.localhost
//   - ensures the branch sandbox is deployed (and allows https://app.lab.localhost:8443)
//   - seeds the catalog and approves all active scenarios via the sandbox admin Lambda
//   - starts/updates the local `kind` cluster (dispatcher + gateway) pointed at
//     the cloud AWS sandbox API with hostSuffix=lab.localhost, appOrigin=https://app.lab.localhost:8443,
//     publicScheme=https, publicPort=8443, secureCookies=true, devPage=false
//   - starts a local HTTPS/WSS TLS proxy on 127.0.0.1:8443 -> 127.0.0.1:8080
//   - starts the local Vite dev server pointed at the sandbox Cognito/API/AppSync
//
// Usage:
//   npm run sandbox:dev                                # deploy if needed, seed+approve, kind + TLS proxy + Vite
//   npm run sandbox:dev -- --deploy                    # force re-deploy before starting
//   npm run sandbox:dev -- --skip-build                # reuse existing local Docker images
//   npm run sandbox:dev -- --skip-cluster              # Vite only (http://localhost:5174)
//   npm run sandbox:approve                            # seed + approve all active scenarios and exit

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSandboxOutputs, resolveBackendConfig, seedSandboxCatalog } from "./deploy-sandbox.mjs";
import { DEFAULT_GATEWAY_PORT, DEFAULT_LOCAL_TLS_PORT, ensureLocalTlsCert, startLocalTlsProxy } from "./local-tls-proxy.mjs";
import { describeArtifact } from "./publish-scenarios.mjs";
import { invokeLambdaJson, parseOutputsPayload, readRunnerSecret } from "./sandbox-integration-test.mjs";
import { deriveSandboxIdentity, detectCurrentBranch, readFlagValue } from "./sandbox-name.mjs";
import { loadCatalog, projectRoot } from "./scenario-catalog.mjs";

export const SANDBOX_GATEWAY_HOST_SUFFIX = "lab.localhost";
export const SANDBOX_GATEWAY_PUBLIC_SCHEME = "https";
export const SANDBOX_GATEWAY_PUBLIC_PORT = DEFAULT_LOCAL_TLS_PORT;
export const SANDBOX_GATEWAY_APP_ORIGIN = `${SANDBOX_GATEWAY_PUBLIC_SCHEME}://app.${SANDBOX_GATEWAY_HOST_SUFFIX}:${SANDBOX_GATEWAY_PUBLIC_PORT}`;
export const SANDBOX_DIRECT_VITE_ORIGIN = "http://localhost:5174";
const APPROVE_CONCURRENCY = 4;

function fail(message) {
  throw new Error(`[sandbox:dev] ${message}`);
}

export function parseSandboxDevArgs(argv, env = process.env) {
  const options = {
    branch: undefined,
    sandboxOverride: env.SANDBOX_NAME_OVERRIDE || undefined,
    forceDeploy: false,
    approveOnly: false,
    skipApprove: false,
    skipCluster: false,
    skipBuild: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--branch") {
      options.branch = readFlagValue(argv, i, "--branch");
      i += 1;
    } else if (arg === "--sandbox") {
      options.sandboxOverride = readFlagValue(argv, i, "--sandbox");
      i += 1;
    } else if (arg === "--deploy") {
      options.forceDeploy = true;
    } else if (arg === "--approve-only") {
      options.approveOnly = true;
    } else if (arg === "--skip-approve") {
      options.skipApprove = true;
    } else if (arg === "--skip-cluster") {
      options.skipCluster = true;
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  if (options.approveOnly && options.skipApprove) {
    fail("cannot combine --approve-only with --skip-approve");
  }
  const resolvedBranch = options.branch ?? detectCurrentBranch(env);
  const identity = deriveSandboxIdentity({ branch: resolvedBranch, sandboxOverride: options.sandboxOverride });
  return { ...options, identity };
}

export function buildSandboxViteEnv(outputs, { appOrigin = SANDBOX_GATEWAY_APP_ORIGIN } = {}) {
  return {
    VITE_API_URL: outputs.api_url,
    VITE_AUTH_MODE: "configured",
    VITE_COGNITO_DOMAIN: outputs.cognito_domain,
    VITE_COGNITO_CLIENT_ID: outputs.cognito_client_id,
    VITE_COGNITO_REDIRECT_URI: `${appOrigin}/auth/callback`,
    VITE_APPSYNC_EVENTS_URL: outputs.appsync_events_realtime_domain,
    VITE_APPSYNC_HTTP_DOMAIN: outputs.appsync_events_http_domain,
    VITE_PRODUCT_SURFACE: "dev",
  };
}

export function buildSandboxClusterEnv({ outputs, runnerSecret, skipBuild = false }) {
  return {
    CONTROL_PLANE_URL: outputs.api_url,
    RUNNER_SHARED_SECRET: runnerSecret,
    GATEWAY_HOST_SUFFIX: SANDBOX_GATEWAY_HOST_SUFFIX,
    GATEWAY_APP_ORIGIN: SANDBOX_GATEWAY_APP_ORIGIN,
    GATEWAY_PUBLIC_SCHEME: SANDBOX_GATEWAY_PUBLIC_SCHEME,
    GATEWAY_PUBLIC_PORT: String(SANDBOX_GATEWAY_PUBLIC_PORT),
    GATEWAY_SECURE_COOKIES: "true",
    GATEWAY_DEV_PAGE: "false",
    GATEWAY_APP_UPSTREAM: "host.docker.internal:5174",
    ...(skipBuild ? { SKIP_IMAGE_BUILD: "1" } : {}),
  };
}

function runInherited(command, args, { env } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: { ...process.env, ...env },
      stdio: "inherit",
    });
    child.on("error", (error) => reject(new Error(`${command} not found: ${error.message}`)));
    child.on("close", (code, signal) => {
      if (code !== 0) reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? `code ${code}`}`));
      else resolveRun();
    });
  });
}

export function deployArgsFor(options) {
  const args = ["scripts/deploy-sandbox.mjs", "deploy"];
  if (options.identity?.branch) args.push("--branch", options.identity.branch);
  if (options.sandboxOverride) args.push("--sandbox", options.sandboxOverride);
  return args;
}

export async function readCachedOutputs(identity, { readFileImpl = readFile } = {}) {
  const file = resolve(projectRoot, "build/sandbox", identity.slug, "outputs.json");
  try {
    const raw = JSON.parse(await readFileImpl(file, "utf8"));
    const parsed = parseOutputsPayload(raw);
    if (parsed.sandbox_name !== identity.sandboxName) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function originAllowedByApi(apiUrl, origin, fetchImpl = globalThis.fetch) {
  const url = `${String(apiUrl).replace(/\/+$/, "")}/api/v1/query`;
  try {
    const response = await fetchImpl(url, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" },
      signal: AbortSignal.timeout(10_000),
    });
    if (typeof response?.status === "number" && response.status >= 500) {
      return "unreachable";
    }
    return response.headers.get("access-control-allow-origin") === origin ? "allowed" : "disallowed";
  } catch {
    return "unreachable";
  }
}

function isMissingSandboxOutputsError(error) {
  const message = String(error?.message ?? error ?? "");
  return /terraform outputs missing/i.test(message) || /no outputs found/i.test(message);
}

export async function ensureSandboxOutputs(
  options,
  {
    readCached = readCachedOutputs,
    resolveBackend = resolveBackendConfig,
    loadOutputs = loadSandboxOutputs,
    runDeploy = (opts) => runInherited(process.execPath, deployArgsFor(opts)),
    checkOrigin = originAllowedByApi,
  } = {},
) {
  const { identity } = options;

  if (options.forceDeploy) {
    await runDeploy(options);
    const fresh = await readCached(identity);
    if (fresh) return fresh;
    const backend = await resolveBackend();
    return await loadOutputs({ identity, backend });
  }

  let outputs = await readCached(identity);
  if (!outputs) {
    const backend = await resolveBackend();
    try {
      outputs = await loadOutputs({ identity, backend });
    } catch (error) {
      if (!isMissingSandboxOutputsError(error)) {
        throw error;
      }
      if (options.approveOnly) {
        fail(`sandbox ${identity.sandboxName} is not deployed yet; run npm run sandbox:deploy first`);
      }
      console.log(`[sandbox:dev] sandbox ${identity.sandboxName} not found; deploying it now...`);
      await runDeploy(options);
      outputs = (await readCached(identity)) ?? (await loadOutputs({ identity, backend }));
    }
  }

  if (!options.approveOnly) {
    const requiredOrigin = options.skipCluster ? SANDBOX_DIRECT_VITE_ORIGIN : SANDBOX_GATEWAY_APP_ORIGIN;
    const status = await checkOrigin(outputs.api_url, requiredOrigin);
    if (status === "unreachable") {
      fail(
        `sandbox API ${outputs.api_url} is unreachable while checking CORS for ${requiredOrigin}; verify network connectivity and run npm run sandbox:status`,
      );
    }
    if (status === "disallowed") {
      console.log(
        `[sandbox:dev] sandbox ${outputs.sandbox_name} does not allow ${requiredOrigin} yet; updating via sandbox:deploy...`,
      );
      await runDeploy(options);
      const backend = await resolveBackend();
      outputs = (await readCached(identity)) ?? (await loadOutputs({ identity, backend }));
    }
  }

  return outputs;
}

export async function approveAllSandboxScenarios(
  outputs,
  { load = loadCatalog, describe = describeArtifact, invoke = invokeLambdaJson } = {},
) {
  const { scenarios } = await load();
  const active = scenarios.filter((scenario) => scenario.manifest.status === "active");
  if (active.length === 0) fail("no active scenarios found in scenarios/");

  const results = [];
  let cursor = 0;
  let stopped = false;

  async function worker() {
    while (!stopped && cursor < active.length) {
      const scenario = active[cursor];
      cursor += 1;
      try {
        const { approval } = await describe(scenario);
        if (stopped) return;
        const res = await invoke(outputs.admin_lambda_name, outputs.aws_region, {
          action: "approveArtifact",
          args: approval,
        });
        results.push({ slug: approval.slug, approvalId: res?.approvalId });
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }

  const workers = Array.from({ length: Math.min(APPROVE_CONCURRENCY, active.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function startVite(outputs, { appOrigin, strictPort }) {
  const viteBin = resolve(projectRoot, "node_modules/vite/bin/vite.js");
  const args = [viteBin, ...(strictPort ? ["--strictPort"] : [])];
  return spawn(process.execPath, args, {
    cwd: projectRoot,
    env: { ...process.env, ...buildSandboxViteEnv(outputs, { appOrigin }) },
    stdio: "inherit",
  });
}

async function main(argv) {
  const options = parseSandboxDevArgs(argv);
  const appUrl = options.skipCluster ? SANDBOX_DIRECT_VITE_ORIGIN : SANDBOX_GATEWAY_APP_ORIGIN;

  let tlsCert = null;
  if (!options.approveOnly && !options.skipCluster) {
    tlsCert = await ensureLocalTlsCert();
  }

  const outputs = await ensureSandboxOutputs(options);

  if (!options.skipApprove) {
    console.log(`[sandbox:dev] seeding scenario catalog in ${outputs.sandbox_name}...`);
    await seedSandboxCatalog(outputs);
    console.log(`[sandbox:dev] approving all active scenarios in ${outputs.sandbox_name}...`);
    const approved = await approveAllSandboxScenarios(outputs);
    console.log(`[sandbox:dev] approved ${approved.length} active scenario(s)`);
  }

  if (options.approveOnly) {
    return;
  }

  let tlsProxy = null;
  if (!options.skipCluster) {
    const runnerSecret = await readRunnerSecret(outputs);
    console.log(`[sandbox:dev] configuring local kind cluster against ${outputs.api_url}...`);
    await runInherited(process.execPath, ["scripts/cluster.mjs", "up"], {
      env: buildSandboxClusterEnv({ outputs, runnerSecret, skipBuild: options.skipBuild }),
    });
    tlsProxy = await startLocalTlsProxy({
      certPath: tlsCert.certPath,
      keyPath: tlsCert.keyPath,
      listenHost: "127.0.0.1",
      listenPort: SANDBOX_GATEWAY_PUBLIC_PORT,
      targetHost: "127.0.0.1",
      targetPort: DEFAULT_GATEWAY_PORT,
    });
  }

  console.log("");
  console.log(`[sandbox:dev] sandbox: ${outputs.sandbox_name} (branch: ${options.identity.branch})`);
  console.log(`[sandbox:dev] API:     ${outputs.api_url}`);
  console.log(`[sandbox:dev] open:    ${appUrl}`);
  if (!options.skipCluster) {
    console.log(
      `[sandbox:dev] TLS proxy listening on https://127.0.0.1:${SANDBOX_GATEWAY_PUBLIC_PORT} -> http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`,
    );
    console.log(
      `[sandbox:dev] sessions run as local kind pods at https://ws-<route>.${SANDBOX_GATEWAY_HOST_SUFFIX}:${SANDBOX_GATEWAY_PUBLIC_PORT} (and pv-*)`,
    );
  }
  console.log(
    `[sandbox:dev] grant operator role (after signing in once):\n  npm run operator:grant -- --function ${outputs.admin_lambda_name} --region ${outputs.aws_region} --email <you@example.com>`,
  );
  console.log(
    "[sandbox:dev] press Ctrl-C to stop Vite & the TLS proxy (run npm run cluster:down to stop kind, npm run sandbox:destroy to delete AWS sandbox)",
  );
  console.log("");

  const vite = startVite(outputs, { appOrigin: appUrl, strictPort: !options.skipCluster });
  let shuttingDown = false;

  const stop = (signal) => {
    shuttingDown = true;
    if (vite.exitCode === null && vite.signalCode === null) vite.kill(signal);
    void tlsProxy?.close();
  };
  const onSigInt = () => stop("SIGINT");
  const onSigTerm = () => stop("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    await new Promise((resolveExit, rejectExit) => {
      vite.on("error", rejectExit);
      vite.on("close", (code, signal) => {
        if (shuttingDown || signal === "SIGINT" || signal === "SIGTERM" || code === 0 || code === 130 || code === 143) {
          resolveExit();
        } else {
          rejectExit(new Error(`vite exited with ${signal ?? `code ${code}`}`));
        }
      });
    });
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await tlsProxy?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message ?? error);
    process.exitCode = 1;
  }
}
