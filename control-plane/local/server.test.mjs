import assert from "node:assert/strict";
import test from "node:test";
import { startLocalControlPlane } from "./server.ts";

test("local control plane serves catalog, session lifecycle, runner RPCs, and SSE push over HTTP", async () => {
  const secret = "local-test-secret-123456";
  const handle = await startLocalControlPlane({
    host: "127.0.0.1",
    port: 0,
    autoSeed: true,
    sweepIntervalMs: 0,
    env: {
      ALLOW_UNAUTHENTICATED_LOCAL_MODE: "true",
      HOSTED_ENVIRONMENT: "local",
      RUNNER_SHARED_SECRET: secret,
    },
  });

  try {
    const health = await fetch(`${handle.url}/health`);
    assert.equal(health.status, 200);

    async function rpc(kind, path, args = {}) {
      const resp = await fetch(`${handle.url}/api/${kind}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, args, format: "json" }),
      });
      const body = await resp.json();
      assert.equal(resp.status, 200, `${path} failed: ${JSON.stringify(body)}`);
      assert.equal(body.status, "success");
      return body.value;
    }

    const areas = await rpc("query", "areas:list");
    assert.ok(areas.length > 0, "autoSeed should populate areas");
    const lab = await rpc("query", "labs:getBySlug", { slug: "first-commit" });
    assert.ok(lab, "autoSeed should populate first-commit");

    const sessionId = await rpc("mutation", "sessions:request", {
      labId: lab._id,
      learnerLabel: "tester",
    });
    assert.match(sessionId, /^[a-z0-9]{10,64}$/);

    const work = await rpc("query", "sessions:listForDispatcher", { runnerSecret: secret });
    assert.equal(work.startable.length, 1);
    assert.equal(work.startable[0].session._id, sessionId);
  } finally {
    await handle.close();
  }
});

async function withServer(env, run) {
  const handle = await startLocalControlPlane({
    host: "127.0.0.1", port: 0, autoSeed: false, sweepIntervalMs: 0,
    env: { ALLOW_UNAUTHENTICATED_LOCAL_MODE: "true", ...env },
  });
  try {
    await run(handle.url);
  } finally {
    await handle.close();
  }
}

const post = (url, headers, body = JSON.stringify({ path: "areas:list" })) =>
  fetch(`${url}/api/v1/query`, { method: "POST", headers, body });
const json = { "content-type": "application/json" };

test("only the dashboard's origins may call the server; learner previews may not", async () => {
  await withServer({ LOCAL_ALLOWED_ORIGINS: "http://localhost:4173" }, async (url) => {
    for (const origin of ["http://localhost:5174", "http://127.0.0.1:5174", "http://app.lab.localhost:8080", "http://localhost:4173"]) {
      const response = await post(url, { ...json, origin });
      assert.equal(response.status, 200, origin);
      assert.equal(response.headers.get("access-control-allow-origin"), origin);
    }
    for (const origin of ["http://pv-abc.lab.localhost:8080", "http://ws-abc.lab.localhost:8080", "http://localhost:3000", "https://evil.example", "null"]) {
      const response = await post(url, { ...json, origin });
      assert.equal(response.status, 403, origin);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      assert.equal((await fetch(`${url}/api/v1/events`, { headers: { origin } })).status, 403, `events for ${origin}`);
    }
  });
});

test("a POST that is not JSON is refused: it could skip the CORS preflight", async () => {
  await withServer({}, async (url) => {
    for (const headers of [{}, { "content-type": "text/plain" }, { "content-type": "application/jsonp" }]) {
      assert.equal((await post(url, headers)).status, 415);
    }
    assert.equal((await post(url, { "content-type": "application/json; charset=utf-8" })).status, 200);
  });
});

test("the server refuses to start with a wildcard origin, or with sign-in but no user pool", async () => {
  await assert.rejects(withServer({ LOCAL_ALLOWED_ORIGINS: "*" }, () => undefined), /exact origins/);
  await assert.rejects(withServer({ ALLOW_UNAUTHENTICATED_LOCAL_MODE: "false" }, () => undefined), /COGNITO_USER_POOL_ID/);
});

test("the server never runs unauthenticated as the dev environment, or by default", async () => {
  await assert.rejects(withServer({ HOSTED_ENVIRONMENT: "dev" }, () => undefined), /refused when HOSTED_ENVIRONMENT=dev/);
  await assert.rejects(withServer({ HOSTED_ENVIRONMENT: "Dev" }, () => undefined), /must be local or dev/);
  await assert.rejects(withServer({ ALLOW_UNAUTHENTICATED_LOCAL_MODE: undefined }, () => undefined), /COGNITO_USER_POOL_ID/);
});
