import assert from "node:assert/strict";
import test from "node:test";
import { buildDevCiConfig, formatGithubEnv } from "./dev-ci-config.mjs";

const backendsConfig = {
  accountId: "442359104502",
  bucket: "learning-lab-platform-production-tfstate-442359104502-us-east-2",
  region: "us-east-2",
  kmsKeyId: "arn:aws:kms:us-east-2:442359104502:key/test-key",
  roots: {
    dev: {
      directory: "infra/aws/environments/dev",
      key: "learning-lab-platform/dev/terraform.tfstate",
    },
  },
};

const hostedEnvsConfig = {
  environments: {
    dev: {
      parentDomain: "learning-lab-platform.rumothy.com",
    },
  },
};

test("buildDevCiConfig works with repo defaults only and omits unset optional TF_VARs", () => {
  const { backendHcl, tfVars } = buildDevCiConfig({ backendsConfig, hostedEnvsConfig, env: {} });

  assert.match(backendHcl, /region\s+=\s+"us-east-2"/);
  assert.match(backendHcl, /key\s+=\s+"learning-lab-platform\/dev\/terraform\.tfstate"/);
  assert.match(backendHcl, /use_lockfile\s+=\s+true/);
  assert.deepEqual(tfVars, {
    TF_VAR_aws_region: "us-east-2",
    TF_VAR_expected_aws_account_id: "442359104502",
    TF_VAR_parent_domain: "learning-lab-platform.rumothy.com",
    TF_VAR_terraform_state_bucket: "learning-lab-platform-production-tfstate-442359104502-us-east-2",
    TF_VAR_terraform_state_key: "learning-lab-platform/dev/terraform.tfstate",
    TF_VAR_terraform_state_kms_key_arn: "arn:aws:kms:us-east-2:442359104502:key/test-key",
  });
});

test("buildDevCiConfig applies optional env overrides including sub claim prefix and boundary ARN", () => {
  const boundaryArn = "arn:aws:iam::442359104502:policy/learning-lab-dev-infra-ci-role-boundary";
  const { tfVars } = buildDevCiConfig({
    backendsConfig,
    hostedEnvsConfig,
    env: {
      DEV_DNS_ZONE_NAME: "rumothy.com",
      DEV_ALERT_EMAIL: "alerts@example.com",
      DEV_DAILY_COST_BUDGET_USD: "15",
      DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS: '["arn:aws:iam::442359104502:user/admin"]',
      DEV_GITHUB_SUB_CLAIM_PREFIX: "repo:rossislike@1/learning-lab-platform@2",
      DEV_ROLE_PERMISSIONS_BOUNDARY_ARN: boundaryArn,
      GITHUB_REPOSITORY: "rossislike/learning-lab-platform",
    },
  });

  assert.equal(tfVars.TF_VAR_dns_zone_name, "rumothy.com");
  assert.equal(tfVars.TF_VAR_alert_email, "alerts@example.com");
  assert.equal(tfVars.TF_VAR_daily_cost_budget_usd, "15");
  assert.equal(tfVars.TF_VAR_cluster_admin_principal_arns, '["arn:aws:iam::442359104502:user/admin"]');
  assert.equal(tfVars.TF_VAR_github_sub_claim_prefix, "repo:rossislike@1/learning-lab-platform@2");
  assert.equal(tfVars.TF_VAR_role_permissions_boundary_arn, boundaryArn);
  assert.equal(tfVars.TF_VAR_github_repository, "rossislike/learning-lab-platform");
});

test("buildDevCiConfig keeps backend region separate from workload region", () => {
  const { backendHcl, tfVars } = buildDevCiConfig({
    backendsConfig,
    hostedEnvsConfig,
    env: {
      AWS_REGION: "us-west-2",
      DEV_TFSTATE_REGION: "us-east-2",
    },
  });

  assert.match(backendHcl, /region\s+=\s+"us-east-2"/);
  assert.equal(tfVars.TF_VAR_aws_region, "us-west-2");
});

test("buildDevCiConfig backendOnly returns backendHcl without TF_VARs or hostedEnvsConfig", () => {
  const { backendHcl, tfVars } = buildDevCiConfig({
    backendsConfig,
    env: { DEV_TFSTATE_REGION: "us-east-1" },
    backendOnly: true,
  });

  assert.match(backendHcl, /region\s+=\s+"us-east-1"/);
  assert.deepEqual(tfVars, {});
});

test("buildDevCiConfig rejects invalid required fields, budget, admin ARNs, and boundary ARN", () => {
  assert.throws(
    () => buildDevCiConfig({ backendsConfig: { ...backendsConfig, accountId: "123" }, hostedEnvsConfig, env: {} }),
    /invalid AWS account ID/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig: { ...backendsConfig, bucket: "" }, hostedEnvsConfig, env: {} }),
    /state bucket is required/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig: { ...backendsConfig, roots: {} }, hostedEnvsConfig, env: {} }),
    /dev state key is required/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig: { ...backendsConfig, kmsKeyId: "" }, hostedEnvsConfig, env: {} }),
    /KMS key ARN is required/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig, hostedEnvsConfig: {}, env: {} }),
    /parent_domain is required/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig, hostedEnvsConfig, env: { DEV_DAILY_COST_BUDGET_USD: "-5" } }),
    /positive number/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig, hostedEnvsConfig, env: { DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS: "not-json" } }),
    /JSON array/,
  );
  assert.throws(
    () => buildDevCiConfig({ backendsConfig, hostedEnvsConfig, env: { DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS: "[123]" } }),
    /non-empty IAM ARN strings/,
  );
  assert.throws(
    () =>
      buildDevCiConfig({
        backendsConfig,
        hostedEnvsConfig,
        env: { DEV_ROLE_PERMISSIONS_BOUNDARY_ARN: "arn:aws:iam::442359104502:policy/*" },
      }),
    /valid IAM policy ARN/,
  );
});

test("formatGithubEnv uses multiline heredoc delimiters safely", () => {
  const formatted = formatGithubEnv({ TF_VAR_parent_domain: "example.com", TF_VAR_alert_email: "a@b.com" });
  assert.match(formatted, /TF_VAR_parent_domain<<DEV_CI_EOF_[0-9a-f]+\nexample\.com\nDEV_CI_EOF_[0-9a-f]+/);
  assert.match(formatted, /TF_VAR_alert_email<<DEV_CI_EOF_[0-9a-f]+\na@b\.com\nDEV_CI_EOF_[0-9a-f]+/);
});
