// Local Kubernetes for the platform: a kind cluster running the dispatcher
// and the gateway from the Helm chart, with scenarios/ mounted into the node.
//
//   npm run cluster:up        create the cluster if needed, build + load images, install the chart
//   npm run cluster:deploy    build + load images and upgrade the chart (after code changes)
//   npm run cluster:status    pods in both namespaces + recent dispatcher/gateway log lines
//   npm run cluster:logs      follow dispatcher + gateway logs
//   npm run cluster:down      delete the cluster
//
// Environment overrides (all optional; defaults come from .env.local and deploy/helm/learning-lab/values.yaml):
//   CONTROL_PLANE_URL         control-plane API URL (defaults to .env.local CONTROL_PLANE_URL / VITE_API_URL)
//   RUNNER_SHARED_SECRET      runner shared secret (defaults to .env.local RUNNER_SHARED_SECRET)
//   GATEWAY_APP_UPSTREAM      host:port for app proxy (default host.docker.internal:5174)
//   GATEWAY_HOST_SUFFIX       override gateway.hostSuffix (e.g. lab.localhost)
//   GATEWAY_APP_ORIGIN        override gateway.appOrigin (e.g. https://app.lab.localhost:8443)
//   GATEWAY_PUBLIC_SCHEME     override gateway.publicScheme (http|https)
//   GATEWAY_PUBLIC_PORT       override gateway.publicPort (e.g. 8443)
//   GATEWAY_SECURE_COOKIES    override gateway.secureCookies (true|false)
//   GATEWAY_DEV_PAGE          override gateway.devPage (true|false)
//   SKIP_IMAGE_BUILD=1        skip docker builds when both local images already exist
//
// Requires: docker, kind, kubectl, helm.

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redactSecrets } from "./deploy-dev.mjs";
import { readEnvLocalValue } from "./env-local.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLUSTER = "learning-lab";
// Named on every helm/kubectl call: the current context may be another cluster
// (deploy:dev switches it to EKS), and local values must never reach that one.
const CONTEXT = `kind-${CLUSTER}`;
const RELEASE = "learning-lab";
const NAMESPACE = "learning-lab";
const SESSIONS_NAMESPACE = "sessions";
const IMAGES = { session: "learning-lab/session-workspace:dev", platform: "learning-lab/platform:dev" };

function fail(message) {
  throw new Error(`[cluster] ${message}`);
}

function parseOptionalBooleanEnv(name, raw) {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  fail(`${name} must be "true" or "false" (got ${JSON.stringify(raw)})`);
}

function parseOptionalPortEnv(name, raw) {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) fail(`${name} must be an integer port 1-65535 (got ${JSON.stringify(raw)})`);
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`${name} must be an integer port 1-65535 (got ${JSON.stringify(raw)})`);
  }
  return port;
}

function run(command, args, { capture = false, env, allowFailure = false, redact = [] } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: { ...process.env, ...env },
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => (stdout += chunk));
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => reject(new Error(`${command} not found: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0 && !allowFailure) {
        return reject(new Error(redactSecrets(`${command} ${args.join(" ")} exited ${code}\n${stderr}`, redact)));
      }
      resolveRun({ code, stdout, stderr });
    });
  });
}

const helm = (args, options) => run("helm", ["--kube-context", CONTEXT, ...args], options);
const kubectl = (args, options) => run("kubectl", ["--context", CONTEXT, ...args], options);

async function requireTools() {
  const checks = [
    ["docker", ["version"]],
    ["kind", ["version"]],
    ["kubectl", ["version", "--client"]],
    ["helm", ["version"]],
  ];
  for (const [tool, args] of checks) {
    const result = await run(tool, args, { capture: true, allowFailure: true }).catch(() => null);
    if (!result || result.code !== 0) fail(`${tool} is required (e.g. brew install ${tool})`);
  }
}

async function settings() {
  const envLocal = new URL("../.env.local", import.meta.url);
  const rawUrl =
    process.env.CONTROL_PLANE_URL ??
    (await readEnvLocalValue("CONTROL_PLANE_URL", envLocal)) ??
    (await readEnvLocalValue("VITE_API_URL", envLocal)) ??
    "http://host.docker.internal:8787";
  // Inside kind pods, loopback on the developer's host is reached via host.docker.internal.
  const controlPlaneUrl = rawUrl.replace(/^http:\/\/(127\.0\.0\.1|localhost)(?=:|\/|$)/i, "http://host.docker.internal");
  const runnerSecret = process.env.RUNNER_SHARED_SECRET ?? (await readEnvLocalValue("RUNNER_SHARED_SECRET", envLocal));
  // Remove from process.env immediately so child processes (docker, kind, kubectl, helm) never inherit it.
  delete process.env.RUNNER_SHARED_SECRET;
  if (!runnerSecret) fail("RUNNER_SHARED_SECRET (in .env.local) is required and must match the control plane");
  return {
    controlPlaneUrl,
    runnerSecret,
    appUpstream: process.env.GATEWAY_APP_UPSTREAM ?? "host.docker.internal:5174",
    hostSuffix: process.env.GATEWAY_HOST_SUFFIX?.trim() || undefined,
    appOrigin: process.env.GATEWAY_APP_ORIGIN?.trim() || undefined,
    publicScheme: process.env.GATEWAY_PUBLIC_SCHEME?.trim() || undefined,
    publicPort: parseOptionalPortEnv("GATEWAY_PUBLIC_PORT", process.env.GATEWAY_PUBLIC_PORT),
    secureCookies: parseOptionalBooleanEnv("GATEWAY_SECURE_COOKIES", process.env.GATEWAY_SECURE_COOKIES),
    devPage: parseOptionalBooleanEnv("GATEWAY_DEV_PAGE", process.env.GATEWAY_DEV_PAGE),
  };
}

async function clusterExists() {
  const { stdout } = await run("kind", ["get", "clusters"], { capture: true, allowFailure: true });
  return stdout.split(/\r?\n/).includes(CLUSTER);
}

async function createCluster() {
  const template = await readFile(resolve(projectRoot, "deploy/kind/cluster.yaml.tpl"), "utf8");
  const rendered = template.replace("__SCENARIOS_PATH__", resolve(projectRoot, "scenarios"));
  await mkdir(resolve(projectRoot, "build"), { recursive: true });
  const configPath = resolve(projectRoot, "build/kind-cluster.yaml");
  await writeFile(configPath, rendered);
  await run("kind", ["create", "cluster", "--name", CLUSTER, "--config", configPath, "--wait", "120s"]);
}

async function imagesExistLocally() {
  for (const image of Object.values(IMAGES)) {
    const res = await run("docker", ["image", "inspect", image], { capture: true, allowFailure: true });
    if (res.code !== 0) return false;
  }
  return true;
}

async function buildImages() {
  if (process.env.SKIP_IMAGE_BUILD === "1") {
    if (await imagesExistLocally()) {
      console.log("[cluster] SKIP_IMAGE_BUILD=1 and local images exist; skipping docker build");
      return;
    }
    console.log("[cluster] SKIP_IMAGE_BUILD=1 was set, but local images are missing; building images...");
  }
  await run("bash", ["images/session-workspace/build.sh"]);
  await run("docker", ["build", "-f", "images/platform/Dockerfile", "-t", IMAGES.platform, "."]);
}

async function loadImages() {
  await run("kind", ["load", "docker-image", IMAGES.session, IMAGES.platform, "--name", CLUSTER]);
}

/**
 * An interrupted `helm upgrade` (Ctrl-C, lost network) leaves the release in a
 * pending-* state that blocks every later upgrade. Roll back to the previous
 * revision when there is one, otherwise uninstall so the install can start over.
 */
async function recoverPendingRelease() {
  const { code, stdout } = await helm(["status", "-n", NAMESPACE, RELEASE, "-o", "json"], { capture: true, allowFailure: true });
  if (code !== 0) return; // not installed yet
  let status;
  try {
    status = JSON.parse(stdout);
  } catch {
    return;
  }
  const state = status?.info?.status;
  if (!["pending-install", "pending-upgrade", "pending-rollback"].includes(state)) return;
  const revision = Number(status?.version ?? 1);
  console.log(`[cluster] release ${RELEASE} is ${state} (revision ${revision}); recovering`);
  if (revision > 1) await helm(["rollback", "-n", NAMESPACE, RELEASE, String(revision - 1), "--wait", "--timeout", "120s"]);
  else await helm(["uninstall", "-n", NAMESPACE, RELEASE, "--wait"]);
}

export function buildHelmUpgradeArgs({
  secretsFile,
  appUpstream,
  hostSuffix,
  appOrigin,
  publicScheme,
  publicPort,
  secureCookies,
  devPage,
}) {
  const args = [
    "upgrade", "--install", RELEASE, "deploy/helm/learning-lab",
    "--namespace", NAMESPACE, "--create-namespace",
    "-f", secretsFile,
    "--set-string", `gateway.appUpstream=${escapeSetValue(appUpstream)}`,
    "--set-string", `images.session=${escapeSetValue(IMAGES.session)}`,
    "--set-string", `images.platform=${escapeSetValue(IMAGES.platform)}`,
  ];
  if (hostSuffix) args.push("--set-string", `gateway.hostSuffix=${escapeSetValue(hostSuffix)}`);
  if (appOrigin) args.push("--set-string", `gateway.appOrigin=${escapeSetValue(appOrigin)}`);
  if (publicScheme) args.push("--set-string", `gateway.publicScheme=${escapeSetValue(publicScheme)}`);
  if (publicPort !== undefined && publicPort !== "") {
    const port = Number(publicPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`publicPort must be an integer 1-65535 (got ${JSON.stringify(publicPort)})`);
    }
    args.push("--set", `gateway.publicPort=${port}`);
  }
  if (typeof secureCookies === "boolean") args.push("--set", `gateway.secureCookies=${secureCookies}`);
  if (typeof devPage === "boolean") args.push("--set", `gateway.devPage=${devPage}`);
  args.push("--wait", "--timeout", "180s");
  return args;
}

export async function withSecretValuesFile(values, callback) {
  const dir = await mkdtemp(join(tmpdir(), "llp-cluster-"));
  const file = join(dir, "secrets.yaml");
  const onSignal = (signal) => {
    rmSync(dir, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await chmod(dir, 0o700);
    await writeFile(file, `${JSON.stringify(values)}\n`, { mode: 0o600, flag: "wx" });
    return await callback(file);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await rm(dir, { recursive: true, force: true });
  }
}

async function deployChart(cfg) {
  const { controlPlaneUrl, runnerSecret, appUpstream, hostSuffix, appOrigin, publicScheme, publicPort, secureCookies, devPage } = cfg;
  await recoverPendingRelease();
  await withSecretValuesFile({ controlPlaneUrl, runnerSecret }, (secretsFile) =>
    helm(
      buildHelmUpgradeArgs({
        secretsFile,
        appUpstream,
        hostSuffix,
        appOrigin,
        publicScheme,
        publicPort,
        secureCookies,
        devPage,
      }),
      { redact: [runnerSecret] },
    ),
  );
  // Pick up new image contents under the same tag.
  await kubectl(["-n", NAMESPACE, "rollout", "restart", "deployment/llp-dispatcher", "deployment/llp-gateway"]);
  await kubectl(["-n", NAMESPACE, "rollout", "status", "deployment/llp-dispatcher", "--timeout=120s"]);
  await kubectl(["-n", NAMESPACE, "rollout", "status", "deployment/llp-gateway", "--timeout=120s"]);
}

/** Helm's --set grammar treats "," and "\\" specially even with --set-string; escape them. */
function escapeSetValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/,/g, "\\,");
}

async function status() {
  await kubectl(["get", "pods", "-n", NAMESPACE, "-o", "wide"], { allowFailure: true });
  await kubectl(["get", "pods", "-n", SESSIONS_NAMESPACE, "-o", "wide"], { allowFailure: true });
  await kubectl(["-n", NAMESPACE, "logs", "deployment/llp-dispatcher", "--tail=20"], { allowFailure: true });
  await kubectl(["-n", NAMESPACE, "logs", "deployment/llp-gateway", "--tail=20"], { allowFailure: true });
}

async function logs() {
  await kubectl(["-n", NAMESPACE, "logs", "-f", "-l", "app.kubernetes.io/part-of=learning-lab", "--all-containers", "--prefix", "--tail=50"]);
}

async function main(argv) {
  const command = argv[0] ?? "up";
  switch (command) {
    case "up": {
      await requireTools();
      const cfg = await settings();
      if (!(await clusterExists())) await createCluster();
      else console.log(`[cluster] kind cluster "${CLUSTER}" already exists`);
      await buildImages();
      await loadImages();
      await deployChart(cfg);
      if (cfg.appOrigin) {
        console.log(`[cluster] up. Gateway: http://127.0.0.1:8080/__llp/health (appOrigin: ${cfg.appOrigin})`);
      } else {
        console.log("[cluster] up. Gateway: http://127.0.0.1:8080/__llp/health ; try: npm run gateway:smoke");
      }
      return;
    }
    case "deploy": {
      await requireTools();
      if (!(await clusterExists())) fail(`cluster "${CLUSTER}" does not exist; run npm run cluster:up`);
      const cfg = await settings();
      await buildImages();
      await loadImages();
      await deployChart(cfg);
      return;
    }
    case "status":
      return status();
    case "logs":
      return logs();
    case "down":
      await run("kind", ["delete", "cluster", "--name", CLUSTER]);
      return;
    default:
      fail(`unknown command ${command} (up|deploy|status|logs|down)`);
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
