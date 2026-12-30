// Deploy the dev environment (ADR 0007, ADR 0008) on top of the Terraform root
// infra/aws/environments/dev. Everything it needs comes from
// `terraform output -json` and RUNNER_SHARED_SECRET (env or `.env.dev`).
//
//   npm run deploy:dev                   # all: images -> control-plane -> chart -> dns -> scenarios -> frontend
//   npm run deploy:dev -- images         # build + push both images to ECR
//   npm run deploy:dev -- control-plane  # bundle & deploy Lambdas, sync runner secret to Secrets Manager, seed catalog
//   npm run deploy:dev -- chart          # network-policy switch + helm upgrade on EKS
//   npm run deploy:dev -- dns            # point *.dev.<domain> at the Ingress load balancer
//   npm run deploy:dev -- scenarios      # publish + approve scenario bundles via admin Lambda
//   npm run deploy:dev -- frontend       # vite build (with Cognito/API/AppSync outputs) -> S3 sync -> CloudFront invalidation
//   npm run deploy:dev -- status         # pods, ingress, URLs
//   npm run deploy:dev -- teardown       # helm uninstall -> wait for ALB -> delete *.dev CNAME

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildControlPlaneLambdas } from "./build-control-plane.mjs";
import { readDevOutputs } from "./dev-outputs.mjs";
import { envDevUrl, readEnvLocalValue } from "./env-local.mjs";
import { projectRoot } from "./scenario-catalog.mjs";

const CHART = "deploy/helm/learning-lab";
const RELEASE = "learning-lab";
const NAMESPACE = "learning-lab";
const SESSIONS_NAMESPACE = "sessions";
const KUBE_CONTEXT = "learning-lab-dev";
const BUILD_DIR = resolve(projectRoot, "build");
const IMAGE_RECORD = resolve(BUILD_DIR, "dev-images.json");
const DEFAULT_IMAGE_PLATFORMS = "linux/amd64,linux/arm64";

function fail(message) {
  throw new Error(`[deploy-dev] ${message}`);
}

/** Replaces every occurrence of each secret in `text` (error messages carry argv and stderr). */
export function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("***");
  }
  return out;
}

function run(command, args, { capture = false, env, cwd = projectRoot, allowFailure = false, redact = [], input } = {}) {
  return new Promise((resolveRun, reject) => {
    const stdin = input === undefined ? (capture ? "ignore" : "inherit") : "pipe";
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: [stdin, capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"],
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
    if (input !== undefined) child.stdin.end(input);
  });
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

export const TEARDOWN_REQUIRED_OUTPUTS = ["cluster_name", "aws_region"];

async function settings({ required } = {}) {
  const outputs = await readDevOutputs(required ? { required } : {});
  const value = async (name) => process.env[name] ?? (await readEnvLocalValue(name, envDevUrl));
  return {
    outputs,
    runnerSecret: await value("RUNNER_SHARED_SECRET"),
    // During a rotation: still accepted until every runner has the new one.
    previousRunnerSecret: await value("PREVIOUS_RUNNER_SHARED_SECRET"),
  };
}

function requireRunnerSecret(config) {
  if (!config.runnerSecret) {
    fail("RUNNER_SHARED_SECRET is required (.env.dev, or CI secret); deploy:dev writes it to Secrets Manager and Helm");
  }
}

export function normalizeImageTag(value) {
  const tag = String(value).trim();
  const short = /^[0-9a-f]{40}$/.test(tag) ? tag.slice(0, 12) : tag;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(short)) fail(`IMAGE_TAG ${JSON.stringify(value)} is not a valid image tag`);
  return short;
}

export function buildxCacheArgs(cache, scope) {
  if (!cache) return [];
  const ref = cache.startsWith("type=gha") && !/(^|,)scope=/.test(cache) ? `${cache},scope=${scope}` : cache;
  return ["--cache-from", ref, "--cache-to", `${ref},mode=max`];
}

async function imageTag() {
  if (process.env.IMAGE_TAG) return normalizeImageTag(process.env.IMAGE_TAG);
  const { stdout } = await run("git", ["rev-parse", "--short=12", "HEAD"], { capture: true });
  const { stdout: changes } = await run("git", ["status", "--porcelain"], { capture: true });
  const sha = stdout.trim();
  return changes.trim() ? `${sha}-dirty-${Math.floor(Date.now() / 1000)}` : sha;
}

async function imageDigest(repository, tag, region) {
  const { code, stdout } = await run(
    "aws",
    ["ecr", "describe-images", "--repository-name", repository, "--image-ids", `imageTag=${tag}`, "--region", region, "--query", "imageDetails[0].imageDigest", "--output", "text"],
    { capture: true, allowFailure: true },
  );
  if (code !== 0) fail(`no image ${repository}:${tag} in ECR (run npm run deploy:dev -- images, or set IMAGE_TAG to a pushed tag)`);
  const digest = stdout.trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) fail(`could not read the digest of ${repository}:${tag}`);
  return digest;
}

async function images({ outputs }) {
  const region = outputs.aws_region;
  const registry = outputs.ecr_repository_urls.platform.split("/")[0];
  const platforms = process.env.IMAGE_PLATFORMS || DEFAULT_IMAGE_PLATFORMS;
  const tag = await imageTag();
  const { stdout: password } = await run("aws", ["ecr", "get-login-password", "--region", region], { capture: true });
  await run("docker", ["login", "--username", "AWS", "--password-stdin", registry], { input: password });

  const sessionRef = `${outputs.ecr_repository_urls["session-workspace"]}:${tag}`;
  const platformRef = `${outputs.ecr_repository_urls.platform}:${tag}`;
  await run("bash", ["images/session-workspace/build.sh", "--push", sessionRef], { env: { PLATFORMS: platforms } });
  await run("docker", [
    "buildx", "build", "--platform", platforms, "-f", "images/platform/Dockerfile", "-t", platformRef,
    ...buildxCacheArgs(process.env.BUILDX_CACHE, "platform"),
    "--push", ".",
  ]);

  const record = {
    tag,
    platforms,
    builtAt: new Date().toISOString(),
    session: `${outputs.ecr_repository_urls["session-workspace"]}@${await imageDigest("learning-lab/session-workspace", tag, region)}`,
    platform: `${outputs.ecr_repository_urls.platform}@${await imageDigest("learning-lab/platform", tag, region)}`,
  };
  await mkdir(BUILD_DIR, { recursive: true });
  await writeFile(IMAGE_RECORD, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`[deploy-dev] images pushed (${platforms}):\n  ${record.session}\n  ${record.platform}`);
  return record;
}

async function readImageRecord({ outputs }) {
  try {
    return JSON.parse(await readFile(IMAGE_RECORD, "utf8"));
  } catch {
    // fall back to ECR below
  }
  const tag = await imageTag();
  if (tag.includes("-dirty-")) {
    fail("no pushed images recorded (build/dev-images.json) and the working tree is dirty; run npm run deploy:dev -- images first, or set IMAGE_TAG to a pushed tag");
  }
  const region = outputs.aws_region;
  console.log(`[deploy-dev] no build/dev-images.json; deploying the images tagged ${tag} in ECR`);
  return {
    tag,
    session: `${outputs.ecr_repository_urls["session-workspace"]}@${await imageDigest("learning-lab/session-workspace", tag, region)}`,
    platform: `${outputs.ecr_repository_urls.platform}@${await imageDigest("learning-lab/platform", tag, region)}`,
  };
}

async function kubeconfig({ outputs }) {
  await run("aws", ["eks", "update-kubeconfig", "--name", outputs.cluster_name, "--region", outputs.aws_region, "--alias", KUBE_CONTEXT], { capture: true });
}

async function enableNetworkPolicies() {
  const configMap = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "amazon-vpc-cni", namespace: "kube-system" },
    data: { "enable-network-policy-controller": "true" },
  };
  await run(
    "kubectl",
    ["--context", KUBE_CONTEXT, "apply", "--server-side", "--field-manager=learning-lab-deploy-dev", "--force-conflicts", "-f", "-"],
    { capture: true, input: JSON.stringify(configMap) },
  );
}

async function withSecretValues(values, callback) {
  await mkdir(BUILD_DIR, { recursive: true });
  const file = resolve(BUILD_DIR, `dev-secrets-${process.pid}-${randomBytes(4).toString("hex")}.yaml`);
  await writeFile(file, `${JSON.stringify(values)}\n`, { mode: 0o600, flag: "wx" });
  try {
    return await callback(file);
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * Writes the runner secret to Secrets Manager (never stored in Terraform state).
 * The AWS CLI reads it from a 0600 file: argv is visible to every process.
 */
export async function putRunnerSecret({ outputs, runnerSecret, previousRunnerSecret }, exec = run) {
  const value = {
    runnerSharedSecret: runnerSecret,
    ...(previousRunnerSecret ? { previousRunnerSharedSecret: previousRunnerSecret } : {}),
  };
  await withSecretValues(value, (file) =>
    exec(
      "aws",
      [
        "secretsmanager", "put-secret-value",
        "--secret-id", outputs.runner_secret_arn,
        "--secret-string", `file://${file}`,
        "--region", outputs.aws_region,
      ],
      { capture: true, redact: [runnerSecret, previousRunnerSecret] },
    ),
  );
}

export async function seedCatalogViaAdminLambda({ outputs }, exec = run) {
  const dir = await mkdtemp(join(tmpdir(), "llp-seed-"));
  const outFile = join(dir, "seed.json");
  try {
    const { stdout } = await exec(
      "aws",
      [
        "lambda", "invoke",
        "--function-name", outputs.admin_lambda_name,
        "--region", outputs.aws_region,
        "--cli-binary-format", "raw-in-base64-out",
        "--payload", JSON.stringify({ action: "seedCatalog" }),
        "--output", "json",
        outFile,
      ],
      { capture: true },
    );
    const meta = JSON.parse((stdout ?? "").trim() || "{}");
    const responseText = await readFile(outFile, "utf8");
    if (meta.FunctionError) fail(`admin Lambda seedCatalog failed: ${responseText}`);
    return responseText.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function controlPlane(config) {
  requireRunnerSecret(config);
  const { outputs } = config;
  const region = outputs.aws_region;

  // 1. Bundle all 4 Lambdas with esbuild
  const bundles = await buildControlPlaneLambdas({ zip: true });

  // 2. Push the runner shared secret to Secrets Manager
  await putRunnerSecret(config);

  // 3. Update each Lambda function's deployment package
  const fnNames = outputs.lambda_function_names;
  for (const [key, fnName] of Object.entries(fnNames)) {
    const bundle = bundles[key];
    if (!bundle) fail(`missing Lambda bundle for ${key}`);
    await run(
      "aws",
      [
        "lambda", "update-function-code",
        "--function-name", fnName,
        "--zip-file", `fileb://${bundle.zipPath}`,
        "--region", region,
      ],
      { capture: true },
    );
    await run(
      "aws",
      ["lambda", "wait", "function-updated", "--function-name", fnName, "--region", region],
      { capture: true },
    );
  }

  // 4. Seed the scenario catalog via the IAM-only admin Lambda
  const seedResponse = await seedCatalogViaAdminLambda(config);
  console.log(`[deploy-dev] control-plane deployed and seeded: ${seedResponse}`);
}

async function chart(config) {
  requireRunnerSecret(config);
  const { outputs, runnerSecret } = config;
  const controlPlaneUrl = outputs.api_url;
  const record = await readImageRecord(config);
  await kubeconfig(config);
  await enableNetworkPolicies();
  await withSecretValues({ controlPlaneUrl, runnerSecret }, (secretsFile) =>
    run(
      "helm",
      [
        "upgrade", "--install", RELEASE, CHART,
        "--kube-context", KUBE_CONTEXT,
        "--namespace", NAMESPACE, "--create-namespace",
        "-f", `${CHART}/values-dev.yaml`,
        "-f", secretsFile,
        "--set-string", `images.session=${record.session}`,
        "--set-string", `images.platform=${record.platform}`,
        "--set-string", `gateway.hostSuffix=${outputs.environment_domain}`,
        "--set-string", `gateway.appOrigin=${outputs.app_url}`,
        "--set-string", `gateway.ingress.certificateArn=${outputs.alb_certificate_arn}`,
        "--set-string", `bundle.s3Bucket=${outputs.bundles_bucket}`,
        "--set-string", `bundle.region=${outputs.aws_region}`,
        "--set-string", `sessions.dnsServiceIp=${outputs.cluster_dns_ip}`,
        "--wait", "--timeout", "300s",
      ],
      { redact: [runnerSecret] },
    ),
  );
  await run("kubectl", ["--context", KUBE_CONTEXT, "-n", NAMESPACE, "rollout", "status", "deployment/llp-gateway", "--timeout=180s"]);
  const hostname = await ingressHostname();
  console.log(`[deploy-dev] chart installed; ingress load balancer: ${hostname ?? "(pending)"}`);
}

async function ingressHostname({ waitMs = 0 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { stdout } = await run(
      "kubectl",
      ["--context", KUBE_CONTEXT, "-n", NAMESPACE, "get", "ingress", "llp-gateway", "-o", "jsonpath={.status.loadBalancer.ingress[0].hostname}"],
      { capture: true, allowFailure: true },
    );
    const hostname = stdout.trim();
    if (hostname) return hostname;
    if (Date.now() >= deadline) return null;
    await sleep(5000);
  }
}

const wildcardRecordName = (outputs) => `*.${outputs.environment_domain}.`;

async function dns(config) {
  const { outputs } = config;
  await kubeconfig(config);
  const hostname = await ingressHostname({ waitMs: 5 * 60 * 1000 });
  if (!hostname) fail("the Ingress has no load balancer hostname yet");
  const name = wildcardRecordName(outputs);
  const change = {
    Comment: "learning-lab dev gateway (scripts/deploy-dev.mjs)",
    Changes: [{ Action: "UPSERT", ResourceRecordSet: { Name: name, Type: "CNAME", TTL: 60, ResourceRecords: [{ Value: hostname }] } }],
  };
  await run("aws", ["route53", "change-resource-record-sets", "--hosted-zone-id", outputs.dns_zone_id, "--change-batch", JSON.stringify(change)], { capture: true });
  console.log(`[deploy-dev] ${name.slice(0, -1)} -> ${hostname}`);
}

async function scenarios() {
  await run("node", ["scripts/publish-scenarios.mjs"]);
}

async function frontend({ outputs }) {
  await run("npx", ["vite", "build", "--mode", "production"], {
    env: {
      VITE_API_URL: outputs.api_url,
      VITE_AUTH_MODE: "configured",
      VITE_COGNITO_DOMAIN: outputs.cognito_domain,
      VITE_COGNITO_CLIENT_ID: outputs.cognito_client_id,
      VITE_APPSYNC_EVENTS_URL: outputs.appsync_events_realtime_domain,
      VITE_APPSYNC_HTTP_DOMAIN: outputs.appsync_events_http_domain,
      VITE_PRODUCT_SURFACE: "dev",
    },
  });
  const bucket = `s3://${outputs.frontend_bucket}`;
  await run("aws", ["s3", "sync", "dist/assets/", `${bucket}/assets/`, "--cache-control", "public,max-age=31536000,immutable", "--region", outputs.aws_region]);
  await run("aws", ["s3", "sync", "dist/", `${bucket}/`, "--exclude", "assets/*", "--cache-control", "no-cache", "--region", outputs.aws_region]);
  await run("aws", ["cloudfront", "create-invalidation", "--distribution-id", outputs.cloudfront_distribution_id, "--paths", "/*"], { capture: true });
  console.log(`[deploy-dev] frontend published: ${outputs.app_url}`);
}

export async function assertClusterAccess({ outputs }, exec = run) {
  const { code, stdout, stderr } = await exec(
    "kubectl",
    ["--context", KUBE_CONTEXT, "auth", "can-i", "get", "pods", "-n", NAMESPACE],
    { capture: true, allowFailure: true },
  );
  if (code !== 0 || stdout.trim() !== "yes") {
    const detail = (stderr || stdout).trim() || "unauthorized";
    fail(
      `cannot access EKS cluster ${outputs.cluster_name}: ${detail} (ensure your IAM principal has EKS access, or run Dev Deploy with step=all/infra-only/chart first)`,
    );
  }
}

async function status(config) {
  const { outputs } = config;
  await kubeconfig(config);
  await assertClusterAccess(config);
  await run("kubectl", ["--context", KUBE_CONTEXT, "get", "pods", "-n", NAMESPACE, "-o", "wide"], { allowFailure: true });
  await run("kubectl", ["--context", KUBE_CONTEXT, "get", "pods", "-n", SESSIONS_NAMESPACE, "-o", "wide"], { allowFailure: true });
  await run("kubectl", ["--context", KUBE_CONTEXT, "-n", NAMESPACE, "get", "ingress"], { allowFailure: true });
  await run("kubectl", ["--context", KUBE_CONTEXT, "-n", NAMESPACE, "logs", "deployment/llp-dispatcher", "--tail=10"], { allowFailure: true });
  await run("kubectl", ["--context", KUBE_CONTEXT, "-n", NAMESPACE, "get", "cronjob,job", "-l", "app.kubernetes.io/name=llp-reaper"], { allowFailure: true });
  console.log(`[deploy-dev] app ${outputs.app_url}; api ${outputs.api_url}; sessions *.${outputs.environment_domain}`);
}

async function waitFor(description, check, { timeoutMs, intervalMs = 10_000 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    console.log(`[deploy-dev] waiting for ${description}…`);
    await sleep(intervalMs);
  }
}

async function teardown(config) {
  const { outputs } = config;
  await kubeconfig(config);
  const uninstall = await run("helm", ["uninstall", RELEASE, "--kube-context", KUBE_CONTEXT, "--namespace", NAMESPACE, "--wait", "--timeout", "300s"], {
    capture: true,
    allowFailure: true,
  });
  if (uninstall.code !== 0 && !/not found/i.test(uninstall.stderr)) fail(`helm uninstall failed:\n${uninstall.stderr}`);
  console.log(`[deploy-dev] ${uninstall.code === 0 ? "release uninstalled" : "release was not installed"}`);

  const ingressGone = await waitFor(
    "the gateway Ingress to be deleted",
    async () => {
      const { code, stderr } = await run("kubectl", ["--context", KUBE_CONTEXT, "-n", NAMESPACE, "get", "ingress", "llp-gateway"], { capture: true, allowFailure: true });
      return code !== 0 && /NotFound|not found/.test(stderr);
    },
    { timeoutMs: 10 * 60 * 1000 },
  );
  if (!ingressGone) fail("the llp-gateway Ingress still exists after 10 min");

  const albsGone = await waitFor(
    "the gateway load balancer to be deleted",
    async () => {
      const { stdout } = await run(
        "aws",
        ["elbv2", "describe-load-balancers", "--region", outputs.aws_region, "--query", "LoadBalancers[?starts_with(LoadBalancerName, 'k8s-')].[LoadBalancerName,VpcId]", "--output", "json"],
        { capture: true },
      );
      const remaining = JSON.parse(stdout || "[]").filter(([, vpcId]) => !outputs.vpc_id || vpcId === outputs.vpc_id);
      return remaining.length === 0;
    },
    { timeoutMs: 5 * 60 * 1000 },
  );
  if (!albsGone) fail("a k8s-* load balancer is still present after 5 min");

  if (outputs.dns_zone_id && outputs.environment_domain) {
    const name = wildcardRecordName(outputs);
    const { stdout } = await run(
      "aws",
      ["route53", "list-resource-record-sets", "--hosted-zone-id", outputs.dns_zone_id, "--start-record-name", name, "--start-record-type", "CNAME", "--max-items", "1", "--output", "json"],
      { capture: true },
    );
    const record = JSON.parse(stdout).ResourceRecordSets?.[0];
    const normalized = record?.Name?.replace(/^\\052/, "*");
    if (record && normalized === name && record.Type === "CNAME") {
      const change = { Comment: "learning-lab dev teardown (scripts/deploy-dev.mjs)", Changes: [{ Action: "DELETE", ResourceRecordSet: record }] };
      await run("aws", ["route53", "change-resource-record-sets", "--hosted-zone-id", outputs.dns_zone_id, "--change-batch", JSON.stringify(change)], { capture: true });
      console.log(`[deploy-dev] deleted ${name.slice(0, -1)} CNAME`);
    } else {
      console.log(`[deploy-dev] no ${name.slice(0, -1)} CNAME to delete`);
    }
  } else {
    console.log("[deploy-dev] skipping wildcard CNAME cleanup (dns_zone_id or environment_domain not present in Terraform outputs)");
  }
  console.log("[deploy-dev] cluster workloads removed; now run: npm run infra:dev:destroy");
}

const COMMANDS = { images, "control-plane": controlPlane, chart, dns, scenarios, frontend, status, teardown };

export const DEPLOY_DEV_COMMANDS = Object.freeze(["all", ...Object.keys(COMMANDS)]);

async function main(argv) {
  const command = argv[0] ?? "all";
  if (command !== "all" && !COMMANDS[command]) fail(`unknown command ${command} (all|${Object.keys(COMMANDS).join("|")})`);
  const config = await settings({ required: command === "teardown" ? TEARDOWN_REQUIRED_OUTPUTS : undefined });
  if (command !== "all") return COMMANDS[command](config);
  requireRunnerSecret(config);
  await images(config);
  await controlPlane(config);
  await chart(config);
  await dns(config);
  await scenarios(config);
  await frontend(config);
  console.log(`[deploy-dev] done: ${config.outputs.app_url}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message ?? error);
    process.exitCode = 1;
  }
}
