// Provision, deploy, inspect, and destroy branch-linked AWS serverless control-plane
// sandboxes (`infra/aws/environments/sandbox`).
//
// Usage:
//   npm run sandbox:deploy  [-- --branch <name> | --sandbox <name>]
//   npm run sandbox:status  [-- --branch <name> | --sandbox <name>]
//   npm run sandbox:destroy [-- --branch <name> | --sandbox <name>]
//   node scripts/deploy-sandbox.mjs outputs [--branch <name> | --sandbox <name>]

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildControlPlaneLambdas } from "./build-control-plane.mjs";
import { redactSecrets } from "./deploy-dev.mjs";
import { deriveSandboxIdentity, detectCurrentBranch, readFlagValue } from "./sandbox-name.mjs";
import { projectRoot } from "./scenario-catalog.mjs";

export const sandboxTerraformRoot = resolve(projectRoot, "infra/aws/environments/sandbox");
const BACKENDS_CONFIG_PATH = resolve(projectRoot, "config/aws-terraform-backends.json");
const SANDBOX_BUILD_ROOT = resolve(projectRoot, "build/sandbox");

const REQUIRED_OUTPUTS = [
  "sandbox_name",
  "aws_region",
  "app_url",
  "api_url",
  "cognito_user_pool_id",
  "cognito_client_id",
  "cognito_domain",
  "appsync_events_http_domain",
  "appsync_events_realtime_domain",
  "dynamodb_table_name",
  "runner_secret_arn",
  "admin_lambda_name",
  "lambda_function_names",
  "stream_dlq_url",
  "sweep_dlq_url",
];

function fail(message) {
  throw new Error(`[sandbox] ${message}`);
}

function run(command, args, { capture = false, env, cwd = projectRoot, allowFailure = false, redact = [], input } = {}) {
  return new Promise((resolveRun, reject) => {
    const stdin = input === undefined ? (capture ? "ignore" : "inherit") : "pipe";
    const awsEnv = command === "aws" ? { AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" } : undefined;
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...awsEnv, ...env },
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

export async function resolveBackendConfig(env = process.env, configPath = BACKENDS_CONFIG_PATH) {
  const fileConfig = JSON.parse(await readFile(configPath, "utf8"));
  const accountId = (env.AWS_ACCOUNT_ID || fileConfig.accountId || "").trim();
  const bucket = (env.SANDBOX_TFSTATE_BUCKET || fileConfig.bucket || "").trim();
  const region = (env.AWS_REGION || fileConfig.region || "us-east-2").trim();
  const kmsKeyId = (env.SANDBOX_TFSTATE_KMS_KEY_ARN || fileConfig.kmsKeyId || "").trim();

  if (!/^[0-9]{12}$/.test(accountId)) fail(`invalid AWS account ID: ${JSON.stringify(accountId)}`);
  if (!bucket) fail("Terraform state bucket is required (config/aws-terraform-backends.json or SANDBOX_TFSTATE_BUCKET)");
  if (!kmsKeyId) fail("Terraform state KMS key ARN is required (config/aws-terraform-backends.json or SANDBOX_TFSTATE_KMS_KEY_ARN)");

  return { accountId, bucket, region, kmsKeyId };
}

function assertSafeHclValue(name, value) {
  if (typeof value !== "string" || !value || /["\r\n\\]/.test(value)) {
    fail(`unsafe HCL backend value for ${name}`);
  }
}

export function renderBackendHcl({ bucket, key, region, accountId, kmsKeyId }) {
  for (const [name, value] of Object.entries({ bucket, key, region, accountId, kmsKeyId })) {
    assertSafeHclValue(name, value);
  }
  return [
    `bucket              = "${bucket}"`,
    `key                 = "${key}"`,
    `region              = "${region}"`,
    `allowed_account_ids = ["${accountId}"]`,
    `encrypt             = true`,
    `kms_key_id          = "${kmsKeyId}"`,
    `use_lockfile        = true`,
    "",
  ].join("\n");
}

export function validateSandboxOutputs(outputs) {
  if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) {
    fail("terraform outputs must be a JSON object");
  }
  const missing = REQUIRED_OUTPUTS.filter((name) => outputs[name] === undefined || outputs[name] === null || outputs[name] === "");
  if (missing.length > 0) {
    fail(`terraform outputs missing: ${missing.join(", ")} (deploy the sandbox first with npm run sandbox:deploy)`);
  }
  return outputs;
}

export function parseSandboxOutputs(json) {
  const parsed = JSON.parse(json || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("terraform outputs must be a JSON object");
  }
  const outputs = Object.fromEntries(Object.entries(parsed).map(([name, entry]) => [name, entry?.value]));
  return validateSandboxOutputs(outputs);
}

export function parseCliArgs(argv, env = process.env) {
  const command = argv[0];
  let branch;
  let sandboxOverride = env.SANDBOX_NAME_OVERRIDE || undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--branch") {
      branch = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--sandbox") {
      sandboxOverride = readFlagValue(argv, i, arg);
      i += 1;
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  const resolvedBranch = branch ?? detectCurrentBranch(env);
  const identity = deriveSandboxIdentity({ branch: resolvedBranch, sandboxOverride });
  return { command, identity };
}

export function terraformColorArgs(env = process.env) {
  const ci = String(env.CI ?? "").trim().toLowerCase();
  return ci && ci !== "0" && ci !== "false" ? ["-no-color"] : [];
}

export function terraformVarArgs(identity, backend, env = process.env) {
  const args = [
    `-var=expected_aws_account_id=${backend.accountId}`,
    `-var=aws_region=${backend.region}`,
    `-var=sandbox_name=${identity.sandboxName}`,
    `-var=branch_name=${identity.branch}`,
  ];
  const boundaryArn = env.SANDBOX_ROLE_PERMISSIONS_BOUNDARY_ARN?.trim();
  if (boundaryArn) {
    args.push(`-var=role_permissions_boundary_arn=${boundaryArn}`);
  }
  return args;
}

async function initSandboxTerraform(identity, backend) {
  const dir = resolve(SANDBOX_BUILD_ROOT, identity.slug);
  await mkdir(dir, { recursive: true });
  const backendFile = resolve(dir, "sandbox.s3.tfbackend");
  const hcl = renderBackendHcl({
    bucket: backend.bucket,
    key: identity.stateKey,
    region: backend.region,
    accountId: backend.accountId,
    kmsKeyId: backend.kmsKeyId,
  });
  await writeFile(backendFile, hcl, { mode: 0o600 });
  await run("terraform", [
    `-chdir=${sandboxTerraformRoot}`,
    "init",
    "-reconfigure",
    "-input=false",
    ...terraformColorArgs(),
    `-backend-config=${backendFile}`,
  ]);
  return dir;
}

export async function listManagedTerraformResources(exec = run, env = process.env) {
  const result = await exec(
    "terraform",
    [`-chdir=${sandboxTerraformRoot}`, "state", "list", ...terraformColorArgs(env)],
    { capture: true, allowFailure: true },
  );
  if (result.code !== 0) {
    if (/No state file was found/i.test(result.stderr ?? "")) {
      return [];
    }
    fail(`terraform state list exited ${result.code}\n${result.stderr || result.stdout}`.trim());
  }
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function loadSandboxOutputs({ identity, backend }) {
  await initSandboxTerraform(identity, backend);
  const { stdout } = await run(
    "terraform",
    [`-chdir=${sandboxTerraformRoot}`, "output", "-json", ...terraformColorArgs()],
    { capture: true },
  );
  return parseSandboxOutputs(stdout);
}

async function withSecretFile(value, callback) {
  await mkdir(SANDBOX_BUILD_ROOT, { recursive: true });
  const file = resolve(SANDBOX_BUILD_ROOT, `secret-${process.pid}-${randomBytes(4).toString("hex")}.json`);
  await writeFile(file, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  try {
    return await callback(file);
  } finally {
    await rm(file, { force: true });
  }
}

export async function ensureSandboxRunnerSecret({ outputs, envSecret }, exec = run) {
  const region = outputs.aws_region;
  const secretId = outputs.runner_secret_arn;

  if (envSecret) {
    await withSecretFile({ runnerSharedSecret: envSecret }, (file) =>
      exec(
        "aws",
        ["secretsmanager", "put-secret-value", "--secret-id", secretId, "--secret-string", `file://${file}`, "--region", region],
        { capture: true, redact: [envSecret] },
      ),
    );
    return { status: "updated" };
  }

  const existing = await exec(
    "aws",
    ["secretsmanager", "get-secret-value", "--secret-id", secretId, "--region", region, "--query", "SecretString", "--output", "text"],
    { capture: true, allowFailure: true },
  );
  if (existing.code !== 0) {
    if (!/ResourceNotFoundException/.test(existing.stderr ?? "")) {
      fail(`failed to read runner secret ${secretId}: ${(existing.stderr || `exit ${existing.code}`).trim()}`);
    }
  } else if (existing.stdout.trim()) {
    try {
      const parsed = JSON.parse(existing.stdout.trim());
      if (typeof parsed.runnerSharedSecret === "string" && parsed.runnerSharedSecret.length >= 16) {
        return { status: "existing" };
      }
    } catch {
      // Rewrite malformed secret below.
    }
  }

  const generated = randomBytes(32).toString("hex");
  await withSecretFile({ runnerSharedSecret: generated }, (file) =>
    exec(
      "aws",
      ["secretsmanager", "put-secret-value", "--secret-id", secretId, "--secret-string", `file://${file}`, "--region", region],
      { capture: true, redact: [generated] },
    ),
  );
  return { status: "generated" };
}

export async function seedSandboxCatalog(outputs, exec = run) {
  const dir = await mkdtemp(join(tmpdir(), "llp-sbx-seed-"));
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

export function formatMarkdownCodeCell(value) {
  const sanitized = String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\|/g, "\\|");
  const longestTicks = Math.max(0, ...(sanitized.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longestTicks + 1);
  const needsPadding = sanitized.startsWith("`") || sanitized.endsWith("`");
  return needsPadding ? `${fence} ${sanitized} ${fence}` : `${fence}${sanitized}${fence}`;
}

async function appendStepSummary(markdown) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`).catch(() => {});
}

async function deploy({ identity, backend }) {
  console.log(`[sandbox] deploying ${identity.sandboxName} (branch: ${identity.branch}, state: ${identity.stateKey})`);
  const outDir = await initSandboxTerraform(identity, backend);

  await run("terraform", [
    `-chdir=${sandboxTerraformRoot}`,
    "apply",
    "-auto-approve",
    "-input=false",
    ...terraformColorArgs(),
    ...terraformVarArgs(identity, backend),
  ]);

  const { stdout: outputsJson } = await run(
    "terraform",
    [`-chdir=${sandboxTerraformRoot}`, "output", "-json", ...terraformColorArgs()],
    { capture: true },
  );
  const outputs = parseSandboxOutputs(outputsJson);
  await writeFile(resolve(outDir, "outputs.json"), `${JSON.stringify(outputs, null, 2)}\n`);

  // 1. Bundle all 4 control-plane Lambdas with esbuild
  const bundles = await buildControlPlaneLambdas({ zip: true });

  // 2. Ensure RUNNER_SHARED_SECRET exists in Secrets Manager
  const secretResult = await ensureSandboxRunnerSecret({
    outputs,
    envSecret: process.env.RUNNER_SHARED_SECRET?.trim() || undefined,
  });
  console.log(`[sandbox] runner shared secret: ${secretResult.status}`);

  // 3. Upload all 4 Lambda packages and wait until active/updated
  const region = outputs.aws_region;
  for (const [key, fnName] of Object.entries(outputs.lambda_function_names)) {
    const bundle = bundles[key];
    if (!bundle) fail(`missing Lambda bundle for ${key}`);
    await run(
      "aws",
      ["lambda", "update-function-code", "--function-name", fnName, "--zip-file", `fileb://${bundle.zipPath}`, "--region", region],
      { capture: true },
    );
    await run("aws", ["lambda", "wait", "function-updated", "--function-name", fnName, "--region", region], { capture: true });
    console.log(`[sandbox] updated Lambda ${key} (${fnName})`);
  }

  // 4. Seed the scenario catalog via the IAM-only admin Lambda
  const seedResponse = await seedSandboxCatalog(outputs);
  console.log(`[sandbox] catalog seeded: ${seedResponse}`);

  console.log(`[sandbox] ready: ${outputs.sandbox_name}`);
  console.log(`  API URL:       ${outputs.api_url}`);
  console.log(`  Cognito Pool:  ${outputs.cognito_user_pool_id}`);
  console.log(`  DynamoDB:      ${outputs.dynamodb_table_name}`);
  console.log(`  AppSync WS:    ${outputs.appsync_events_realtime_domain}`);

  await appendStepSummary(
    [
      `### Sandbox Deployed: ${formatMarkdownCodeCell(outputs.sandbox_name)}`,
      "",
      `| Resource | Value |`,
      `| --- | --- |`,
      `| Branch | ${formatMarkdownCodeCell(identity.branch)} |`,
      `| State Key | ${formatMarkdownCodeCell(identity.stateKey)} |`,
      `| API URL | ${formatMarkdownCodeCell(outputs.api_url)} |`,
      `| Cognito User Pool | ${formatMarkdownCodeCell(outputs.cognito_user_pool_id)} |`,
      `| DynamoDB Table | ${formatMarkdownCodeCell(outputs.dynamodb_table_name)} |`,
      `| AppSync Events WS | ${formatMarkdownCodeCell(outputs.appsync_events_realtime_domain)} |`,
    ].join("\n"),
  );
}

async function printOutputs({ identity, backend }) {
  const outputs = await loadSandboxOutputs({ identity, backend });
  console.log(JSON.stringify(outputs, null, 2));
}

async function status({ identity, backend }) {
  const outputs = await loadSandboxOutputs({ identity, backend });
  const region = outputs.aws_region;

  const healthResp = await fetch(`${outputs.api_url.replace(/\/+$/, "")}/health`, {
    signal: AbortSignal.timeout(15_000),
  });
  const healthBody = await healthResp.text();
  console.log(`[sandbox] GET /health -> ${healthResp.status} ${healthBody}`);

  for (const [key, fnName] of Object.entries(outputs.lambda_function_names)) {
    const { stdout } = await run(
      "aws",
      [
        "lambda", "get-function-configuration",
        "--function-name", fnName,
        "--region", region,
        "--query", "{State:State,LastUpdateStatus:LastUpdateStatus,Runtime:Runtime}",
        "--output", "json",
      ],
      { capture: true },
    );
    console.log(`[sandbox] lambda.${key} (${fnName}): ${stdout.trim()}`);
  }

  for (const [label, url] of [
    ["stream-dlq", outputs.stream_dlq_url],
    ["sweep-dlq", outputs.sweep_dlq_url],
  ]) {
    const { stdout } = await run(
      "aws",
      [
        "sqs", "get-queue-attributes",
        "--queue-url", url,
        "--attribute-names", "ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible",
        "--region", region,
        "--output", "json",
      ],
      { capture: true },
    );
    console.log(`[sandbox] ${label}: ${stdout.trim()}`);
  }

  if (!healthResp.ok) fail(`health check returned HTTP ${healthResp.status}`);
}

async function destroy({ identity, backend }) {
  console.log(`[sandbox] destroying ${identity.sandboxName} (branch: ${identity.branch}, state: ${identity.stateKey})`);
  const outDir = await initSandboxTerraform(identity, backend);

  const managedResources = await listManagedTerraformResources();
  if (managedResources.length === 0) {
    console.warn(
      `[sandbox] warning: Terraform state for ${identity.sandboxName} is empty (no managed resources to destroy); double-check --branch/--sandbox if you expected resources`,
    );
    await rm(resolve(outDir, "outputs.json"), { force: true });
    await appendStepSummary(
      `### Sandbox Destroy (No Resources Found): ${formatMarkdownCodeCell(identity.sandboxName)}\n\n` +
        `Branch: ${formatMarkdownCodeCell(identity.branch)} · State key: ${formatMarkdownCodeCell(identity.stateKey)}\n\n` +
        `> **Warning:** Terraform state for ${formatMarkdownCodeCell(identity.sandboxName)} is empty (no managed resources to destroy); double-check \`--branch\`/\`--sandbox\` (or \`sandbox_name\`) if you expected resources.`,
    );
    return;
  }

  await run("terraform", [
    `-chdir=${sandboxTerraformRoot}`,
    "destroy",
    "-auto-approve",
    "-input=false",
    ...terraformColorArgs(),
    ...terraformVarArgs(identity, backend),
  ]);

  await rm(resolve(outDir, "outputs.json"), { force: true });
  console.log(`[sandbox] destroyed ${identity.sandboxName}`);

  await appendStepSummary(
    `### Sandbox Destroyed: ${formatMarkdownCodeCell(identity.sandboxName)}\n\nBranch: ${formatMarkdownCodeCell(identity.branch)} · State key: ${formatMarkdownCodeCell(identity.stateKey)}`,
  );
}

const COMMANDS = { deploy, outputs: printOutputs, status, destroy };

async function main(argv) {
  const { command, identity } = parseCliArgs(argv);
  if (!command || !COMMANDS[command]) {
    fail(`usage: node scripts/deploy-sandbox.mjs <${Object.keys(COMMANDS).join("|")}> [--branch <name>] [--sandbox <name>]`);
  }
  const backend = await resolveBackendConfig();
  await COMMANDS[command]({ identity, backend });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message ?? error);
    process.exitCode = 1;
  }
}
