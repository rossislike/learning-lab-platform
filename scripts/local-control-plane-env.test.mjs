import assert from "node:assert/strict";
import test from "node:test";
import { resolveLocalControlPlaneEnv } from "./local-control-plane-env.mjs";

const resolveWith = (processEnv, envLocal = {}) =>
  resolveLocalControlPlaneEnv(processEnv, async (name) => envLocal[name]);

test("without configured auth the unauthenticated default stays with the server", async () => {
  const env = await resolveWith({ PATH: "/bin" }, { RUNNER_SHARED_SECRET: "s", VITE_AUTH_MODE: "disabled" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.RUNNER_SHARED_SECRET, "s");
  assert.equal(env.ALLOW_UNAUTHENTICATED_LOCAL_MODE, undefined);
});

test("configured auth turns unauthenticated mode off and takes the client id from the Vite value", async () => {
  const env = await resolveWith(
    {},
    { VITE_AUTH_MODE: "configured", COGNITO_USER_POOL_ID: "us-east-2_test", VITE_COGNITO_CLIENT_ID: "client" },
  );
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
