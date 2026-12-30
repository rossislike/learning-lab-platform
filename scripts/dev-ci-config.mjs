// Generates `infra/aws/environments/dev/dev.s3.tfbackend` and exports `TF_VAR_*`
// into `$GITHUB_ENV` for `.github/workflows/dev-apply.yml` and `dev-destroy.yml`.
//
// Reads canonical defaults from `config/aws-terraform-backends.json` and
// `config/hosted-environments.json`, allowing optional GitHub Actions variables
// to override or supply environment-specific inputs (DNS zone, alert email, etc.).

import { randomBytes } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { renderBackendHcl } from "./deploy-sandbox.mjs";
import { projectRoot } from "./scenario-catalog.mjs";

const BACKENDS_PATH = resolve(projectRoot, "config/aws-terraform-backends.json");
const HOSTED_ENVS_PATH = resolve(projectRoot, "config/hosted-environments.json");
const DEV_BACKEND_PATH = resolve(projectRoot, "infra/aws/environments/dev/dev.s3.tfbackend");
const IAM_POLICY_ARN_RE = /^arn:[a-z-]+:iam::[0-9]{12}:policy\/[A-Za-z0-9+=,.@_/-]+$/;

function fail(message) {
  throw new Error(`[dev-ci-config] ${message}`);
}

export function buildDevCiConfig({ backendsConfig, hostedEnvsConfig = {}, env = process.env, backendOnly = false }) {
  const accountId = (env.AWS_ACCOUNT_ID || backendsConfig.accountId || "").trim();
  const backendRegion = (env.DEV_TFSTATE_REGION || backendsConfig.region || "us-east-2").trim();
  const workloadRegion = (env.AWS_REGION || backendsConfig.region || "us-east-2").trim();
  const bucket = (env.DEV_TFSTATE_BUCKET || backendsConfig.bucket || "").trim();
  const key = (backendsConfig.roots?.dev?.key || "").trim();
  const kmsKeyId = (env.DEV_TFSTATE_KMS_KEY_ARN || backendsConfig.kmsKeyId || "").trim();

  if (!/^[0-9]{12}$/.test(accountId)) fail(`invalid AWS account ID: ${JSON.stringify(accountId)}`);
  if (!backendRegion) fail("Terraform state region is required");
  if (!bucket) fail("Terraform state bucket is required");
  if (!key) fail("Terraform dev state key is required in config/aws-terraform-backends.json");
  if (!kmsKeyId) fail("Terraform state KMS key ARN is required");

  const backendHcl = renderBackendHcl({ bucket, key, region: backendRegion, accountId, kmsKeyId });

  if (backendOnly) {
    return { backendHcl, tfVars: {} };
  }

  const parentDomain = (env.DEV_PARENT_DOMAIN || hostedEnvsConfig.environments?.dev?.parentDomain || "").trim();
  if (!parentDomain) fail("parent_domain is required (config/hosted-environments.json or DEV_PARENT_DOMAIN)");
  if (!workloadRegion) fail("AWS_REGION is required");

  const tfVars = {
    TF_VAR_aws_region: workloadRegion,
    TF_VAR_expected_aws_account_id: accountId,
    TF_VAR_parent_domain: parentDomain,
    TF_VAR_terraform_state_bucket: bucket,
    TF_VAR_terraform_state_key: key,
    TF_VAR_terraform_state_kms_key_arn: kmsKeyId,
  };

  const optionalStrings = [
    ["DEV_DNS_ZONE_NAME", "TF_VAR_dns_zone_name"],
    ["DEV_ALERT_EMAIL", "TF_VAR_alert_email"],
    ["DEV_GATEWAY_ALB_ARN_SUFFIX", "TF_VAR_gateway_alb_arn_suffix"],
    ["DEV_GITHUB_SUB_CLAIM_PREFIX", "TF_VAR_github_sub_claim_prefix"],
    ["GITHUB_REPOSITORY", "TF_VAR_github_repository"],
  ];
  for (const [envKey, tfVar] of optionalStrings) {
    const val = env[envKey]?.trim();
    if (val) tfVars[tfVar] = val;
  }

  const boundaryArn = env.DEV_ROLE_PERMISSIONS_BOUNDARY_ARN?.trim();
  if (boundaryArn) {
    if (!IAM_POLICY_ARN_RE.test(boundaryArn)) {
      fail(`DEV_ROLE_PERMISSIONS_BOUNDARY_ARN must be a valid IAM policy ARN without wildcards (got ${JSON.stringify(boundaryArn)})`);
    }
    tfVars.TF_VAR_role_permissions_boundary_arn = boundaryArn;
  }

  const budgetRaw = env.DEV_DAILY_COST_BUDGET_USD?.trim();
  if (budgetRaw) {
    const parsed = Number(budgetRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      fail(`DEV_DAILY_COST_BUDGET_USD must be a positive number (got ${JSON.stringify(budgetRaw)})`);
    }
    tfVars.TF_VAR_daily_cost_budget_usd = String(parsed);
  }

  const adminsRaw = env.DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS?.trim();
  if (adminsRaw) {
    let parsed;
    try {
      parsed = JSON.parse(adminsRaw);
    } catch {
      fail("DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS must be a JSON array of IAM ARNs");
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item.trim().length > 0)) {
      fail("DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS must be a JSON array of non-empty IAM ARN strings");
    }
    tfVars.TF_VAR_cluster_admin_principal_arns = JSON.stringify(parsed);
  }

  return { backendHcl, tfVars };
}

export function formatGithubEnv(vars) {
  const delimiter = `DEV_CI_EOF_${randomBytes(8).toString("hex")}`;
  const lines = [];
  for (const [key, value] of Object.entries(vars)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`invalid env var name: ${key}`);
    lines.push(`${key}<<${delimiter}`, String(value), delimiter);
  }
  return `${lines.join("\n")}\n`;
}

async function main(argv = process.argv.slice(2)) {
  let backendOnly = false;
  for (const arg of argv) {
    if (arg === "--backend-only") backendOnly = true;
    else fail(`unknown argument: ${arg}`);
  }

  const backendsConfig = JSON.parse(await readFile(BACKENDS_PATH, "utf8"));
  const hostedEnvsConfig = backendOnly ? {} : JSON.parse(await readFile(HOSTED_ENVS_PATH, "utf8"));
  const { backendHcl, tfVars } = buildDevCiConfig({ backendsConfig, hostedEnvsConfig, env: process.env, backendOnly });

  await writeFile(DEV_BACKEND_PATH, backendHcl, { mode: 0o600 });
  if (!backendOnly && process.env.GITHUB_ENV) {
    await appendFile(process.env.GITHUB_ENV, formatGithubEnv(tfVars));
  }
  if (backendOnly) {
    console.log("[dev-ci-config] wrote dev.s3.tfbackend (backend-only)");
  } else {
    console.log(
      `[dev-ci-config] wrote dev.s3.tfbackend and configured ${Object.keys(tfVars).length} TF_VAR_* entries (${tfVars.TF_VAR_parent_domain})`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
