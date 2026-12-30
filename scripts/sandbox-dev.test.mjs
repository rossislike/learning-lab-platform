import assert from "node:assert/strict";
import { access, stat } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { buildHelmUpgradeArgs, withSecretValuesFile } from "./cluster.mjs";
import {
  approveAllSandboxScenarios,
  buildSandboxClusterEnv,
  buildSandboxViteEnv,
  deployArgsFor,
  ensureSandboxOutputs,
  originAllowedByApi,
  parseSandboxDevArgs,
  readCachedOutputs,
  SANDBOX_DIRECT_VITE_ORIGIN,
  SANDBOX_GATEWAY_APP_ORIGIN,
  SANDBOX_GATEWAY_HOST_SUFFIX,
  SANDBOX_GATEWAY_PUBLIC_PORT,
  SANDBOX_GATEWAY_PUBLIC_SCHEME,
} from "./sandbox-dev.mjs";

const sampleOutputs = {
  sandbox_name: "llp-sbx-test-123456",
  aws_region: "us-east-2",
  app_url: "https://llp-sbx-test-123456.sandbox.local",
  api_url: "https://abc123.execute-api.us-east-2.amazonaws.com",
  cognito_user_pool_id: "us-east-2_TestPool",
  cognito_client_id: "client123",
  cognito_domain: "https://llp-sbx-test-123456-442359104502.auth.us-east-2.amazoncognito.com",
  appsync_events_http_domain: "abc.appsync-api.us-east-2.amazonaws.com",
  appsync_events_realtime_domain: "abc.appsync-realtime-api.us-east-2.amazonaws.com",
  dynamodb_table_name: "llp-sbx-test-123456-control-plane",
  runner_secret_arn: "arn:aws:secretsmanager:us-east-2:442359104502:secret:llp-sbx-test-123456/runner-shared-secret-xyz",
  admin_lambda_name: "llp-sbx-test-123456-control-plane-admin",
  lambda_function_names: {
    api: "llp-sbx-test-123456-control-plane-api",
    sweep: "llp-sbx-test-123456-control-plane-sweep",
    streamPublisher: "llp-sbx-test-123456-control-plane-stream-publisher",
    admin: "llp-sbx-test-123456-control-plane-admin",
  },
  stream_dlq_url: "https://sqs.us-east-2.amazonaws.com/442359104502/llp-sbx-test-123456-stream-publisher-dlq",
  sweep_dlq_url: "https://sqs.us-east-2.amazonaws.com/442359104502/llp-sbx-test-123456-sweep-dlq",
};

const sampleIdentity = {
  branch: "feat/demo",
  slug: "test-123456",
  sandboxName: "llp-sbx-test-123456",
  stateKey: "learning-lab-platform/sandboxes/test-123456/terraform.tfstate",
  appUrl: "https://llp-sbx-test-123456.sandbox.local",
};

test("parseSandboxDevArgs parses flags and rejects unknown, missing-value, or contradictory flags", () => {
  const parsed = parseSandboxDevArgs(
    ["--branch", "aws-serverless-migration", "--deploy", "--skip-build"],
    {},
  );
  assert.equal(parsed.forceDeploy, true);
  assert.equal(parsed.skipBuild, true);
  assert.equal(parsed.skipCluster, false);
  assert.equal(parsed.identity.branch, "aws-serverless-migration");

  assert.throws(() => parseSandboxDevArgs(["--branch"], {}), /--branch requires a value/);
  assert.throws(() => parseSandboxDevArgs(["--sandbox"], {}), /--sandbox requires a value/);
  assert.throws(() => parseSandboxDevArgs(["--bogus"], { SANDBOX_BRANCH: "feat/x" }), /unknown argument/);
  assert.throws(
    () => parseSandboxDevArgs(["--approve-only", "--skip-approve"], { SANDBOX_BRANCH: "feat/x" }),
    /cannot combine --approve-only with --skip-approve/,
  );
});

test("deployArgsFor preserves both --branch and --sandbox", () => {
  assert.deepEqual(
    deployArgsFor({ identity: { branch: "feat/a" }, sandboxOverride: "custom-sbx" }),
    ["scripts/deploy-sandbox.mjs", "deploy", "--branch", "feat/a", "--sandbox", "custom-sbx"],
  );
  assert.deepEqual(
    deployArgsFor({ identity: { branch: "feat/a" }, sandboxOverride: undefined }),
    ["scripts/deploy-sandbox.mjs", "deploy", "--branch", "feat/a"],
  );
});

test("buildSandboxViteEnv wires Cognito, API Gateway, AppSync, and explicit VITE_COGNITO_REDIRECT_URI", () => {
  assert.deepEqual(buildSandboxViteEnv(sampleOutputs), {
    VITE_API_URL: sampleOutputs.api_url,
    VITE_AUTH_MODE: "configured",
    VITE_COGNITO_DOMAIN: sampleOutputs.cognito_domain,
    VITE_COGNITO_CLIENT_ID: sampleOutputs.cognito_client_id,
    VITE_COGNITO_REDIRECT_URI: `${SANDBOX_GATEWAY_APP_ORIGIN}/auth/callback`,
    VITE_APPSYNC_EVENTS_URL: sampleOutputs.appsync_events_realtime_domain,
    VITE_APPSYNC_HTTP_DOMAIN: sampleOutputs.appsync_events_http_domain,
    VITE_PRODUCT_SURFACE: "dev",
  });

  const direct = buildSandboxViteEnv(sampleOutputs, { appOrigin: SANDBOX_DIRECT_VITE_ORIGIN });
  assert.equal(direct.VITE_COGNITO_REDIRECT_URI, "http://localhost:5174/auth/callback");
});

test("buildSandboxClusterEnv configures kind gateway for HTTPS *.lab.localhost:8443 and __Host-llp cookies", () => {
  const env = buildSandboxClusterEnv({
    outputs: sampleOutputs,
    runnerSecret: "s3cret",
    skipBuild: true,
  });
  assert.deepEqual(env, {
    CONTROL_PLANE_URL: sampleOutputs.api_url,
    RUNNER_SHARED_SECRET: "s3cret",
    GATEWAY_HOST_SUFFIX: SANDBOX_GATEWAY_HOST_SUFFIX,
    GATEWAY_APP_ORIGIN: SANDBOX_GATEWAY_APP_ORIGIN,
    GATEWAY_PUBLIC_SCHEME: SANDBOX_GATEWAY_PUBLIC_SCHEME,
    GATEWAY_PUBLIC_PORT: String(SANDBOX_GATEWAY_PUBLIC_PORT),
    GATEWAY_SECURE_COOKIES: "true",
    GATEWAY_DEV_PAGE: "false",
    GATEWAY_APP_UPSTREAM: "host.docker.internal:5174",
    SKIP_IMAGE_BUILD: "1",
  });
});

test("buildHelmUpgradeArgs keeps dev:all defaults untouched and supports HTTPS/secureCookies/devPage overrides", () => {
  const plain = buildHelmUpgradeArgs({
    secretsFile: "/tmp/secrets.yaml",
    appUpstream: "host.docker.internal:5174",
  });
  assert.ok(plain.includes("-f"));
  assert.ok(plain.includes("/tmp/secrets.yaml"));
  assert.ok(!plain.some((arg) => arg.startsWith("gateway.hostSuffix=")));
  assert.ok(!plain.some((arg) => arg.startsWith("gateway.appOrigin=")));
  assert.ok(!plain.some((arg) => arg.startsWith("gateway.publicScheme=")));
  assert.ok(!plain.some((arg) => arg.startsWith("gateway.publicPort=")));
  assert.ok(!plain.some((arg) => arg.startsWith("gateway.secureCookies=")));
  assert.ok(!plain.some((arg) => arg.startsWith("gateway.devPage=")));

  const sandbox = buildHelmUpgradeArgs({
    secretsFile: "/tmp/secrets.yaml",
    appUpstream: "host.docker.internal:5174",
    hostSuffix: "lab.localhost",
    appOrigin: "https://app.lab.localhost:8443",
    publicScheme: "https",
    publicPort: 8443,
    secureCookies: true,
    devPage: false,
  });
  assert.ok(sandbox.includes("gateway.hostSuffix=lab.localhost"));
  assert.ok(sandbox.includes("gateway.appOrigin=https://app.lab.localhost:8443"));
  assert.ok(sandbox.includes("gateway.publicScheme=https"));
  assert.ok(sandbox.includes("gateway.publicPort=8443"));
  assert.ok(sandbox.includes("gateway.secureCookies=true"));
  assert.ok(sandbox.includes("gateway.devPage=false"));

  assert.throws(
    () =>
      buildHelmUpgradeArgs({
        secretsFile: "/tmp/secrets.yaml",
        appUpstream: "host.docker.internal:5174",
        publicPort: 99999,
      }),
    /publicPort must be an integer/,
  );
});

test("withSecretValuesFile uses 0o700 dir + 0o600 file and cleans up on success and error", async () => {
  let seenFile = null;
  let seenDir = null;
  await withSecretValuesFile({ runnerSecret: "super-secret" }, async (file) => {
    seenFile = file;
    seenDir = dirname(file);
    const dirStat = await stat(seenDir);
    const fileStat = await stat(seenFile);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
  });
  await assert.rejects(access(seenFile), { code: "ENOENT" });
  await assert.rejects(access(seenDir), { code: "ENOENT" });

  let errorDir = null;
  await assert.rejects(
    withSecretValuesFile({ runnerSecret: "super-secret" }, async (file) => {
      errorDir = dirname(file);
      throw new Error("boom");
    }),
    /boom/,
  );
  await assert.rejects(access(errorDir), { code: "ENOENT" });
});

test("readCachedOutputs ignores cached files whose sandbox_name does not match identity", async () => {
  const valid = await readCachedOutputs(sampleIdentity, {
    readFileImpl: async () => JSON.stringify(sampleOutputs),
  });
  assert.equal(valid?.sandbox_name, sampleIdentity.sandboxName);

  const mismatched = await readCachedOutputs(sampleIdentity, {
    readFileImpl: async () => JSON.stringify({ ...sampleOutputs, sandbox_name: "llp-sbx-other-999999" }),
  });
  assert.equal(mismatched, null);
});

test("originAllowedByApi distinguishes allowed, disallowed, and unreachable (network/5xx)", async () => {
  const allowed = await originAllowedByApi("https://api.example.test", SANDBOX_GATEWAY_APP_ORIGIN, async () => ({
    status: 204,
    headers: new Headers({ "access-control-allow-origin": SANDBOX_GATEWAY_APP_ORIGIN }),
  }));
  assert.equal(allowed, "allowed");

  const disallowed = await originAllowedByApi("https://api.example.test", SANDBOX_GATEWAY_APP_ORIGIN, async () => ({
    status: 204,
    headers: new Headers({}),
  }));
  assert.equal(disallowed, "disallowed");

  const serverError = await originAllowedByApi("https://api.example.test", SANDBOX_GATEWAY_APP_ORIGIN, async () => ({
    status: 503,
    headers: new Headers({}),
  }));
  assert.equal(serverError, "unreachable");

  const networkError = await originAllowedByApi("https://api.example.test", SANDBOX_GATEWAY_APP_ORIGIN, async () => {
    throw new Error("network down");
  });
  assert.equal(networkError, "unreachable");
});

test("ensureSandboxOutputs handles cached hit, disallowed CORS redeploy, unreachable error, and non-missing Terraform errors", async () => {
  const baseOptions = {
    identity: sampleIdentity,
    forceDeploy: false,
    approveOnly: false,
    skipCluster: false,
  };

  // 1. Cached hit + allowed origin -> no deploy
  let deployCount = 0;
  const cached = await ensureSandboxOutputs(baseOptions, {
    readCached: async () => sampleOutputs,
    checkOrigin: async () => "allowed",
    runDeploy: async () => {
      deployCount += 1;
    },
  });
  assert.equal(cached.sandbox_name, sampleOutputs.sandbox_name);
  assert.equal(deployCount, 0);

  // 2. Disallowed origin -> triggers deploy
  deployCount = 0;
  const updated = await ensureSandboxOutputs(baseOptions, {
    readCached: async () => sampleOutputs,
    resolveBackend: async () => ({}),
    checkOrigin: async () => "disallowed",
    runDeploy: async () => {
      deployCount += 1;
    },
  });
  assert.equal(updated.sandbox_name, sampleOutputs.sandbox_name);
  assert.equal(deployCount, 1);

  // 3. Unreachable origin -> throws without deploying
  deployCount = 0;
  await assert.rejects(
    ensureSandboxOutputs(baseOptions, {
      readCached: async () => sampleOutputs,
      checkOrigin: async () => "unreachable",
      runDeploy: async () => {
        deployCount += 1;
      },
    }),
    /unreachable/i,
  );
  assert.equal(deployCount, 0);

  // 4. Auth/permission error in loadSandboxOutputs -> throws without deploying
  deployCount = 0;
  await assert.rejects(
    ensureSandboxOutputs(baseOptions, {
      readCached: async () => null,
      resolveBackend: async () => ({}),
      loadOutputs: async () => {
        throw new Error("ExpiredToken: AWS credentials expired");
      },
      runDeploy: async () => {
        deployCount += 1;
      },
    }),
    /ExpiredToken/,
  );
  assert.equal(deployCount, 0);

  // 5. Missing Terraform outputs -> deploys automatically
  deployCount = 0;
  const deployed = await ensureSandboxOutputs(baseOptions, {
    readCached: async () => (deployCount > 0 ? sampleOutputs : null),
    resolveBackend: async () => ({}),
    loadOutputs: async () => {
      throw new Error("[sandbox] terraform outputs missing: api_url");
    },
    checkOrigin: async () => "allowed",
    runDeploy: async () => {
      deployCount += 1;
    },
  });
  assert.equal(deployed.sandbox_name, sampleOutputs.sandbox_name);
  assert.equal(deployCount, 1);
});

test("approveAllSandboxScenarios approves only active scenarios and stops workers on first error", async () => {
  const invoked = [];
  const results = await approveAllSandboxScenarios(sampleOutputs, {
    load: async () => ({
      scenarios: [
        { manifest: { slug: "first-commit", status: "active" } },
        { manifest: { slug: "archived-lab", status: "archived" } },
        { manifest: { slug: "filesystem-basics", status: "active" } },
      ],
    }),
    describe: async (scenario) => ({
      approval: { slug: scenario.manifest.slug, environment: "dev" },
    }),
    invoke: async (fnName, region, payload) => {
      invoked.push({ fnName, region, payload });
      return { ok: true, approvalId: `ap-${payload.args.slug}` };
    },
  });

  assert.equal(results.length, 2);
  assert.deepEqual(
    invoked.map((i) => i.payload.args.slug).sort(),
    ["filesystem-basics", "first-commit"],
  );
  assert.equal(invoked[0].fnName, sampleOutputs.admin_lambda_name);
  assert.equal(invoked[0].region, "us-east-2");

  // Early cancellation on first error: remaining scenarios beyond initial batch must not start
  const started = [];
  const manyActive = Array.from({ length: 12 }, (_, idx) => ({
    manifest: { slug: `lab-${idx}`, status: "active" },
  }));
  await assert.rejects(
    approveAllSandboxScenarios(sampleOutputs, {
      load: async () => ({ scenarios: manyActive }),
      describe: async (scenario) => {
        started.push(scenario.manifest.slug);
        if (scenario.manifest.slug === "lab-0") throw new Error("approval boom");
        await new Promise((r) => setTimeout(r, 15));
        return { approval: { slug: scenario.manifest.slug, environment: "dev" } };
      },
      invoke: async () => ({ ok: true, approvalId: "ap-x" }),
    }),
    /approval boom/,
  );
  assert.ok(started.length <= 4, `expected workers to stop after initial batch, but started ${started.length}`);
});
