import assert from "node:assert/strict";
import test from "node:test";
import { startLocalControlPlane } from "../control-plane/local/server.ts";
import { resolveLocalControlPlaneEnv } from "./local-control-plane-env.mjs";

const resolveWith = (processEnv, envLocal = {}) =>
  resolveLocalControlPlaneEnv(processEnv, async (name) => envLocal[name]);

const COGNITO = { COGNITO_USER_POOL_ID: "us-east-2_test", VITE_COGNITO_CLIENT_ID: "client" };

/** Starts the real server on a resolved environment; returns the status of a query without a token. */
async function anonymousQueryStatus(processEnv, envLocal) {
  const handle = await startLocalControlPlane({
    env: await resolveWith(processEnv, envLocal), host: "127.0.0.1", port: 0, autoSeed: false, sweepIntervalMs: 0,
  });
  try {
    const response = await fetch(`${handle.url}/api/v1/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "users:current" }),
    });
    return response.status;
  } finally {
    await handle.close();
  }
}

test("without sign-in the local server starts unauthenticated, with nothing else to set", async () => {
  const env = await resolveWith({ PATH: "/bin" }, { RUNNER_SHARED_SECRET: "s", VITE_AUTH_MODE: "disabled" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.RUNNER_SHARED_SECRET, "s");
  for (const envLocal of [{}, { VITE_AUTH_MODE: "" }, { VITE_AUTH_MODE: "disabled" }]) {
    assert.equal(await anonymousQueryStatus({}, envLocal), 200, JSON.stringify(envLocal));
  }
});

test("with sign-in the local server turns away a query without a token", async () => {
  assert.equal(await anonymousQueryStatus({}, { VITE_AUTH_MODE: "configured", ...COGNITO }), 401);
});

test("unauthenticated mode switched off stays off, also when the value is blank", async () => {
  for (const value of ["false", ""]) {
    const flag = { ALLOW_UNAUTHENTICATED_LOCAL_MODE: value };
    await assert.rejects(anonymousQueryStatus(flag, { ALLOW_UNAUTHENTICATED_LOCAL_MODE: "true" }), /COGNITO_USER_POOL_ID/);
    await assert.rejects(anonymousQueryStatus({}, flag), /COGNITO_USER_POOL_ID/);
    assert.equal(await anonymousQueryStatus(flag, COGNITO), 401);
  }
});

test("the dev environment is never unauthenticated, wherever it is set", async () => {
  const dev = { HOSTED_ENVIRONMENT: "dev" };
  for (const [processEnv, envLocal] of [[dev, {}], [{}, dev]]) {
    await assert.rejects(anonymousQueryStatus(processEnv, envLocal), /COGNITO_USER_POOL_ID/);
    await assert.rejects(
      anonymousQueryStatus({ ...processEnv, ALLOW_UNAUTHENTICATED_LOCAL_MODE: "true" }, envLocal),
      /refused when HOSTED_ENVIRONMENT=dev/,
    );
    assert.equal(await anonymousQueryStatus(processEnv, { ...envLocal, ...COGNITO }), 401);
  }
  await assert.rejects(anonymousQueryStatus({}, { HOSTED_ENVIRONMENT: "dev # approved bundles" }), /must be local or dev/);
});

test("an unknown auth mode is refused by name instead of turning sign-in off", async () => {
  for (const mode of ["configurd", "Configured", "configured ", "configured # Cognito"]) {
    await assert.rejects(resolveWith({}, { VITE_AUTH_MODE: mode, ...COGNITO }), (error) => {
      assert.ok(error.message.includes(`must be disabled or configured, not "${mode}"`), error.message);
      return true;
    });
  }
});

test("sign-in and an explicit unauthenticated mode contradict each other", async () => {
  await assert.rejects(
    resolveWith({ ALLOW_UNAUTHENTICATED_LOCAL_MODE: "true" }, { VITE_AUTH_MODE: "configured", ...COGNITO }),
    /contradicts/,
  );
});

test("configured auth turns unauthenticated mode off and takes the client id from the Vite value", async () => {
  const env = await resolveWith({}, { VITE_AUTH_MODE: "configured", ...COGNITO });
  assert.equal(env.ALLOW_UNAUTHENTICATED_LOCAL_MODE, "false");
  assert.equal(env.COGNITO_CLIENT_ID, "client");
});

test("configured auth without a pool or client id refuses to start", async () => {
  await assert.rejects(resolveWith({ VITE_AUTH_MODE: "configured" }), /COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID/);
  await assert.rejects(
    resolveWith({ VITE_AUTH_MODE: "configured", COGNITO_USER_POOL_ID: "us-east-2_test" }),
    /needs COGNITO_CLIENT_ID/,
  );
});

test("the process environment wins over .env.local", async () => {
  const env = await resolveWith({ RUNNER_SHARED_SECRET: "process" }, { RUNNER_SHARED_SECRET: "file" });
  assert.equal(env.RUNNER_SHARED_SECRET, "process");
});
