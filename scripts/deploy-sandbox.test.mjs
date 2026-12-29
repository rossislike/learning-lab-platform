import assert from "node:assert/strict";
import { access, readFile, stat } from "node:fs/promises";
import test from "node:test";
import {
  ensureSandboxRunnerSecret,
  formatMarkdownCodeCell,
  parseCliArgs,
  parseSandboxOutputs,
  renderBackendHcl,
  resolveBackendConfig,
  terraformVarArgs,
  validateSandboxOutputs,
} from "./deploy-sandbox.mjs";

const sampleOutputs = {
  sandbox_name: { value: "llp-sbx-test-123456" },
  branch_name: { value: "feat/test" },
  aws_region: { value: "us-east-2" },
  app_url: { value: "https://llp-sbx-test-123456.sandbox.local" },
  api_url: { value: "https://abc123.execute-api.us-east-2.amazonaws.com" },
  cognito_user_pool_id: { value: "us-east-2_TestPool" },
  cognito_client_id: { value: "client123" },
  cognito_domain: { value: "https://llp-sbx-test-123456-442359104502.auth.us-east-2.amazoncognito.com" },
  appsync_events_http_domain: { value: "abc.appsync-api.us-east-2.amazonaws.com" },
  appsync_events_realtime_domain: { value: "abc.appsync-realtime-api.us-east-2.amazonaws.com" },
  dynamodb_table_name: { value: "llp-sbx-test-123456-control-plane" },
  runner_secret_arn: { value: "arn:aws:secretsmanager:us-east-2:442359104502:secret:llp-sbx-test-123456/runner-shared-secret-xyz" },
  admin_lambda_name: { value: "llp-sbx-test-123456-control-plane-admin" },
  lambda_function_names: {
    value: {
      api: "llp-sbx-test-123456-control-plane-api",
      sweep: "llp-sbx-test-123456-control-plane-sweep",
      streamPublisher: "llp-sbx-test-123456-control-plane-stream-publisher",
      admin: "llp-sbx-test-123456-control-plane-admin",
    },
  },
  stream_dlq_url: { value: "https://sqs.us-east-2.amazonaws.com/442359104502/llp-sbx-test-123456-stream-publisher-dlq" },
  sweep_dlq_url: { value: "https://sqs.us-east-2.amazonaws.com/442359104502/llp-sbx-test-123456-sweep-dlq" },
};

test("resolveBackendConfig reads defaults and allows environment variable overrides", async () => {
  const defaults = await resolveBackendConfig({});
  assert.match(defaults.accountId, /^[0-9]{12}$/);
  assert.ok(defaults.bucket.length > 0);
  assert.ok(defaults.kmsKeyId.length > 0);

  const overridden = await resolveBackendConfig({
    AWS_ACCOUNT_ID: "123456789012",
    AWS_REGION: "us-west-2",
    SANDBOX_TFSTATE_BUCKET: "custom-tfstate-bucket",
    SANDBOX_TFSTATE_KMS_KEY_ARN: "arn:aws:kms:us-west-2:123456789012:key/test",
  });
  assert.deepEqual(overridden, {
    accountId: "123456789012",
    region: "us-west-2",
    bucket: "custom-tfstate-bucket",
    kmsKeyId: "arn:aws:kms:us-west-2:123456789012:key/test",
  });
});

test("renderBackendHcl produces valid S3 lockfile backend config and rejects injection", () => {
  const hcl = renderBackendHcl({
    bucket: "my-bucket",
    key: "learning-lab-platform/sandboxes/feat-123456/terraform.tfstate",
    region: "us-east-2",
    accountId: "442359104502",
    kmsKeyId: "arn:aws:kms:us-east-2:442359104502:key/abc",
  });
  assert.match(hcl, /key\s+=\s+"learning-lab-platform\/sandboxes\/feat-123456\/terraform\.tfstate"/);
  assert.match(hcl, /use_lockfile\s+=\s+true/);
  assert.throws(
    () =>
      renderBackendHcl({
        bucket: 'bad"bucket',
        key: "k",
        region: "us-east-2",
        accountId: "442359104502",
        kmsKeyId: "kms",
      }),
    /unsafe HCL/,
  );
});

test("parseSandboxOutputs flattens values and reports missing keys", () => {
  const parsed = parseSandboxOutputs(JSON.stringify(sampleOutputs));
  assert.equal(parsed.api_url, "https://abc123.execute-api.us-east-2.amazonaws.com");
  assert.equal(parsed.lambda_function_names.admin, "llp-sbx-test-123456-control-plane-admin");

  const { api_url, sweep_dlq_url, ...partial } = sampleOutputs;
  void api_url;
  void sweep_dlq_url;
  assert.throws(() => parseSandboxOutputs(JSON.stringify(partial)), /missing: api_url, sweep_dlq_url/);
});

test("ensureSandboxRunnerSecret writes private 0600 temp file and removes it", async () => {
  const outputs = parseSandboxOutputs(JSON.stringify(sampleOutputs));
  let capturedFile;
  const exec = async (_cmd, args) => {
    assert.doesNotMatch(args.join(" "), /super-secret-value/);
    capturedFile = args[args.indexOf("--secret-string") + 1].replace(/^file:\/\//, "");
    assert.equal((await stat(capturedFile)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(capturedFile, "utf8")), {
      runnerSharedSecret: "super-secret-value",
    });
    return { code: 0, stdout: "", stderr: "" };
  };

  const result = await ensureSandboxRunnerSecret({ outputs, envSecret: "super-secret-value" }, exec);
  assert.equal(result.status, "updated");
  await assert.rejects(access(capturedFile), { code: "ENOENT" });
});

test("ensureSandboxRunnerSecret keeps existing valid secret when no envSecret is provided", async () => {
  const outputs = parseSandboxOutputs(JSON.stringify(sampleOutputs));
  const calls = [];
  const exec = async (_cmd, args) => {
    calls.push(args[1]);
    return { code: 0, stdout: JSON.stringify({ runnerSharedSecret: "0123456789abcdef0123456789abcdef" }), stderr: "" };
  };
  const result = await ensureSandboxRunnerSecret({ outputs, envSecret: undefined }, exec);
  assert.equal(result.status, "existing");
  assert.deepEqual(calls, ["get-secret-value"]);
});

test("ensureSandboxRunnerSecret generates a fresh secret when Secrets Manager has no version yet", async () => {
  const outputs = parseSandboxOutputs(JSON.stringify(sampleOutputs));
  let writtenPayload;
  const exec = async (_cmd, args) => {
    if (args[1] === "get-secret-value") return { code: 254, stdout: "", stderr: "ResourceNotFoundException" };
    const file = args[args.indexOf("--secret-string") + 1].replace(/^file:\/\//, "");
    writtenPayload = JSON.parse(await readFile(file, "utf8"));
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureSandboxRunnerSecret({ outputs, envSecret: undefined }, exec);
  assert.equal(result.status, "generated");
  assert.match(writtenPayload.runnerSharedSecret, /^[0-9a-f]{64}$/);
});

test("ensureSandboxRunnerSecret rethrows non-404 AWS errors without overwriting the secret", async () => {
  const outputs = parseSandboxOutputs(JSON.stringify(sampleOutputs));
  const calls = [];
  const exec = async (_cmd, args) => {
    calls.push(args[1]);
    return { code: 254, stdout: "", stderr: "An error occurred (AccessDeniedException) when calling GetSecretValue" };
  };
  await assert.rejects(
    ensureSandboxRunnerSecret({ outputs, envSecret: undefined }, exec),
    /AccessDeniedException/,
  );
  assert.deepEqual(calls, ["get-secret-value"]);
});

test("parseCliArgs parses commands and rejects missing flag values", () => {
  const parsed = parseCliArgs(["deploy", "--branch", "feat/x"], {});
  assert.equal(parsed.command, "deploy");
  assert.equal(parsed.identity.branch, "feat/x");

  assert.throws(() => parseCliArgs(["destroy", "--branch"], { SANDBOX_BRANCH: "main" }), /--branch requires a value/);
  assert.throws(() => parseCliArgs(["destroy", "--sandbox"], { SANDBOX_BRANCH: "main" }), /--sandbox requires a value/);
  assert.throws(() => parseCliArgs(["status", "--branch", "--sandbox", "s1"], {}), /--branch requires a value/);
  assert.throws(() => parseCliArgs(["deploy", "--nope"], { SANDBOX_BRANCH: "main" }), /unknown argument/);
});

test("terraformVarArgs includes role_permissions_boundary_arn only when env var is set", () => {
  const identity = { sandboxName: "llp-sbx-test-123456", branch: "feat/test" };
  const backend = { accountId: "442359104502", region: "us-east-2" };

  const withoutBoundary = terraformVarArgs(identity, backend, {});
  assert.ok(!withoutBoundary.some((arg) => arg.includes("role_permissions_boundary_arn")));

  const withBoundary = terraformVarArgs(identity, backend, {
    SANDBOX_ROLE_PERMISSIONS_BOUNDARY_ARN: "arn:aws:iam::442359104502:policy/learning-lab-sandbox-ci-role-boundary",
  });
  assert.ok(
    withBoundary.includes(
      "-var=role_permissions_boundary_arn=arn:aws:iam::442359104502:policy/learning-lab-sandbox-ci-role-boundary",
    ),
  );
});

test("validateSandboxOutputs rejects flattened objects missing required keys", () => {
  const flat = parseSandboxOutputs(JSON.stringify(sampleOutputs));
  assert.equal(validateSandboxOutputs(flat).sandbox_name, "llp-sbx-test-123456");

  const { api_url, ...incomplete } = flat;
  void api_url;
  assert.throws(() => validateSandboxOutputs(incomplete), /missing: api_url/);
});

test("formatMarkdownCodeCell escapes pipes, newlines, and backticks safely", () => {
  assert.equal(formatMarkdownCodeCell("feat/simple"), "`feat/simple`");
  assert.equal(formatMarkdownCodeCell("feat/a|b\nc"), "`feat/a\\|b c`");
  assert.equal(formatMarkdownCodeCell("feat/`ticks`"), "`` feat/`ticks` ``");
});
