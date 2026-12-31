import assert from "node:assert/strict";
import test from "node:test";
import { createControlPlane } from "../../application/index.ts";
import { InMemoryControlPlaneRepository } from "../dynamodb/inMemoryRepository.ts";
import { profileFromIdToken } from "./cognitoJwt.ts";
import {
  AGENT_MUTATION_PATHS,
  BROWSER_MUTATION_PATHS,
  BROWSER_QUERY_PATHS,
  createHttpRouter,
  RUNNER_MUTATION_PATHS,
  RUNNER_QUERY_PATHS,
} from "./router.ts";
import { isAllowedRunnerPrincipal, parseRunnerIamAllowlist } from "./runnerIam.ts";
import { createRunnerSecretsLoader, parseRunnerSecrets } from "./secrets.ts";

const SECRET = "runner-secret-for-tests";

function setup({ local = false, repo = new InMemoryControlPlaneRepository(), ...options } = {}) {
  const app = createControlPlane({
    repo,
    config: {
      allowUnauthenticatedLocalMode: local,
      hostedEnvironment: "local",
      runnerSharedSecret: SECRET,
      maxActiveSessions: 5,
    },
  });
  const router = createHttpRouter({
    app,
    jwtVerifier: {
      verifyBearer: async (token) =>
        token === "ada" ? { subject: "ada", issuer: "https://cognito.test", tokenIdentifier: "cognito|ada" } : null,
    },
    allowUnauthenticatedLocalMode: local,
    ...options,
  });
  const call = async (route, path, { args = {}, bearer, ...request } = {}) => {
    const response = await router({
      method: "POST",
      path: route,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      body: JSON.stringify({ path, args }),
      ...request,
    });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };
  return { call, repo };
}

test("hosted: each surface serves only its own paths", async () => {
  const { call } = setup();
  const surfaces = [
    ["query", BROWSER_QUERY_PATHS, RUNNER_QUERY_PATHS],
    ["mutation", BROWSER_MUTATION_PATHS, RUNNER_MUTATION_PATHS],
  ];
  for (const [kind, browserPaths, runnerPaths] of surfaces) {
    for (const path of browserPaths) {
      assert.equal((await call(`/api/${kind}`, path, { bearer: "ada" })).status, 404, `${path} on the runner surface`);
      assert.equal((await call(`/api/iam/${kind}`, path, { bearer: "ada", runnerIamAuthorized: true })).status, 404, `${path} on the IAM surface`);
    }
    for (const path of runnerPaths) {
      const args = { runnerSecret: SECRET };
      assert.equal((await call(`/api/v1/${kind}`, path, { bearer: "ada", args })).status, 404, `${path} on the browser surface`);
      assert.notEqual((await call(`/api/${kind}`, path, { args })).status, 404, `${path} on the runner surface`);
    }
  }
  for (const path of AGENT_MUTATION_PATHS) {
    assert.equal((await call("/api/v1/mutation", path, { bearer: "ada" })).status, 404);
    assert.equal((await call("/api/iam/mutation", path, { runnerIamAuthorized: true })).status, 404);
    assert.equal((await call("/api/mutation", path)).status, 400, "reaches argument validation");
  }
});

test("hosted: every browser path but users:viewer needs a verified identity", async () => {
  const { call } = setup();
  for (const [kind, paths] of [["query", BROWSER_QUERY_PATHS], ["mutation", BROWSER_MUTATION_PATHS]]) {
    for (const path of paths) {
      for (const bearer of [undefined, "forged"]) {
        const { status, body } = await call(`/api/v1/${kind}`, path, { bearer });
        if (path === "users:viewer") assert.deepEqual(body.value, { user: null, operator: false });
        else assert.equal(status, 401, path);
      }
    }
  }
  assert.equal((await call("/api/v1/query", "areas:list", { bearer: "ada" })).status, 200);
  const times = await call("/api/v1/query", "progress:exerciseTimes", { bearer: "ada" });
  assert.deepEqual([times.status, times.body.value], [200, []]);
});

test("unauthenticated local mode serves browser paths on both surfaces, but never opens the IAM routes", async () => {
  const { call } = setup({ local: true });
  assert.equal((await call("/api/query", "areas:list")).status, 200);
  assert.equal((await call("/api/v1/query", "areas:list")).status, 200);
  assert.equal((await call("/api/iam/query", "sessions:listForDispatcher")).status, 403);
});

test("the IAM surface needs an allowlisted principal; elsewhere the IAM flag means nothing", async () => {
  const { call } = setup();
  const list = "sessions:listForDispatcher";
  assert.equal((await call("/api/iam/query", list, { runnerIamAuthorized: true })).status, 200);
  assert.equal((await call("/api/iam/query", list, { args: { runnerSecret: SECRET } })).status, 403);
  assert.equal((await call("/api/query", list, { runnerIamAuthorized: true })).status, 401);
});

test("runner allowlist matches role sessions and nothing else, and fails closed", () => {
  const allowlist = parseRunnerIamAllowlist(" arn:aws:iam::111122223333:role/eks/dispatcher , arn:aws:iam::111122223333:user/ops");
  const allowed = (arn) => isAllowedRunnerPrincipal(arn, allowlist);
  assert.equal(allowed("arn:aws:sts::111122223333:assumed-role/dispatcher/eks-session"), true);
  assert.equal(allowed("arn:aws:iam::111122223333:user/ops"), true);
  assert.equal(allowed("arn:aws:sts::999999999999:assumed-role/dispatcher/eks-session"), false, "another account");
  assert.equal(allowed("arn:aws:sts::111122223333:assumed-role/admin/dispatcher"), false, "a session named like the role");
  assert.equal(allowed("arn:aws:iam::111122223333:root"), false);
  assert.equal(allowed(undefined), false);
  assert.equal(isAllowedRunnerPrincipal("arn:aws:iam::111122223333:user/ops", parseRunnerIamAllowlist(undefined)), false);
});

test("runner secrets are loaded for shared-secret runner calls only", async () => {
  let loads = 0;
  const { call } = setup({
    loadRunnerSecrets: async () => {
      loads += 1;
      return ["current", "previous"];
    },
  });
  await call("/api/v1/query", "areas:list", { bearer: "ada" });
  await call("/api/mutation", "steps:recordStepResult");
  await call("/api/iam/query", "sessions:listForDispatcher", { runnerIamAuthorized: true });
  assert.equal(loads, 0);
  const list = (runnerSecret) => call("/api/query", "sessions:listForDispatcher", { args: { runnerSecret } });
  assert.equal((await list("current")).status, 200);
  assert.equal((await list("previous")).status, 200, "the rotated-out secret still works");
  assert.equal((await list(SECRET)).status, 401, "the loaded secrets replace the configured one");
  assert.equal(loads, 3);
});

test("an unexpected error is logged with its request id and never shown to the caller", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const repo = new InMemoryControlPlaneRepository();
  const secretError = new Error("arn:aws:dynamodb:us-east-2:111122223333:table/x is not authorized");
  repo.listAreas = async () => {
    throw secretError;
  };
  const { call } = setup({ repo });
  const { status, body } = await call("/api/v1/query", "areas:list", { bearer: "ada", requestId: "req-1" });
  assert.equal(status, 500);
  assert.deepEqual(body, { status: "error", code: "INTERNAL_ERROR", errorMessage: "Internal server error", requestId: "req-1" });
  assert.deepEqual(logged.mock.calls[0].arguments[1], { requestId: "req-1", path: "areas:list", error: secretError });
});

test("malformed bodies are refused as client errors", async () => {
  const { call } = setup();
  for (const body of ["{", "null", "[]", '"x"', '{"path":"areas:list","args":[]}']) {
    assert.equal((await call("/api/v1/query", "", { body, bearer: "ada" })).status, 400, body);
  }
});

test("profile claims: only a verified email, and only from the same user's ID token", () => {
  const owner = { subject: "ada", issuer: "https://cognito.test" };
  const claims = { sub: "ada", iss: "https://cognito.test", name: "Ada", email: "ada@example.test" };
  assert.deepEqual(profileFromIdToken({ ...claims, email_verified: true }, owner), { name: "Ada", email: "ada@example.test" });
  for (const email_verified of [false, undefined, "true"]) {
    assert.deepEqual(profileFromIdToken({ ...claims, email_verified }, owner), { name: "Ada" });
  }
  assert.deepEqual(profileFromIdToken({ ...claims, email_verified: true, sub: "bob" }, owner), {});
});

test("runner secrets: formats, rotation, and failing closed", () => {
  assert.deepEqual(parseRunnerSecrets("plain"), ["plain"]);
  assert.deepEqual(parseRunnerSecrets('{"runnerSharedSecret":"new","previousRunnerSharedSecret":"old"}\n'), ["new", "old"]);
  for (const unusable of [undefined, "", "{}", '{"previousRunnerSharedSecret":"old"}', "{broken"]) {
    assert.deepEqual(parseRunnerSecrets(unusable), []);
  }
});

test("runner secrets: cached, refreshed after the TTL, and served stale while Secrets Manager fails", async (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  let clock = 0;
  let calls = 0;
  let answer = () => ({ SecretString: "one" });
  const load = createRunnerSecretsLoader({
    secretArn: "arn:test",
    now: () => clock,
    client: {
      send: async () => {
        calls += 1;
        return answer();
      },
    },
  });
  const MINUTE = 60_000;
  assert.deepEqual(await load(), ["one"]);
  answer = () => {
    throw new Error("throttled");
  };
  clock = 4 * MINUTE;
  assert.deepEqual(await load(), ["one"]);
  assert.equal(calls, 1, "cached");
  clock = 6 * MINUTE;
  assert.deepEqual(await load(), ["one"], "stale");
  assert.deepEqual(await load(), ["one"]);
  assert.equal(calls, 2, "an outage is not asked about on every request");
  assert.equal(warned.mock.callCount(), 1);
  answer = () => ({ SecretString: "two" });
  clock = 7 * MINUTE;
  assert.deepEqual(await load(), ["two"]);

  const cold = createRunnerSecretsLoader({ secretArn: "arn:test", client: { send: async () => { throw new Error("down"); } } });
  await assert.rejects(cold(), /down/, "nothing to fall back to");
});
