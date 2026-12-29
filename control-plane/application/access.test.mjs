import assert from "node:assert/strict";
import test from "node:test";
import {
  hashAgentToken,
  isOperator,
  learnerOwnerKey,
  requireOperator,
  requireRunnerAuth,
  requireSessionAgent,
  requireSessionOwner,
} from "./access.ts";
import { InMemoryControlPlaneRepository } from "../adapters/dynamodb/inMemoryRepository.ts";

const defaultConfig = {
  allowUnauthenticatedLocalMode: false,
  hostedEnvironment: "local",
  runnerSharedSecret: "test-runner-secret",
};

test("learner access requires authentication by default", () => {
  assert.throws(() => learnerOwnerKey({ identity: null }, defaultConfig), /Authentication required/);
});

test("local escape hatch is explicit and refused in dev", () => {
  assert.equal(
    learnerOwnerKey({ identity: null }, { ...defaultConfig, allowUnauthenticatedLocalMode: true }),
    null,
  );
  assert.throws(
    () =>
      learnerOwnerKey(
        { identity: null },
        { ...defaultConfig, allowUnauthenticatedLocalMode: true, hostedEnvironment: "dev" },
      ),
    /not allowed in the dev environment/,
  );
  assert.equal(
    learnerOwnerKey(
      { identity: { subject: "a", issuer: "iss", tokenIdentifier: "iss|a" } },
      { ...defaultConfig, allowUnauthenticatedLocalMode: true, hostedEnvironment: "dev" },
    ),
    "iss|a",
  );
});

test("session ownership does not disclose another learner's session", async () => {
  const repo = new InMemoryControlPlaneRepository();
  const ctx = { identity: { subject: "a", issuer: "iss", tokenIdentifier: "iss|a" } };
  await assert.rejects(
    requireSessionOwner(repo, ctx, defaultConfig, { sessionOwnerKey: "iss|b" }),
    /Session not found/,
  );
});

test("operators: role on user row, everyone in anonymous local mode, nobody else", async () => {
  const repo = new InMemoryControlPlaneRepository();
  await repo.upsertUser({
    tokenIdentifier: "iss|op",
    subject: "op",
    displayName: "Op",
    timestamp: 1,
    newUserId: "u1",
  });
  await repo.setUserRole("iss|op", "operator", 2);

  const learnerCtx = { identity: { subject: "a", issuer: "iss", tokenIdentifier: "iss|a" } };
  const opCtx = { identity: { subject: "op", issuer: "iss", tokenIdentifier: "iss|op" } };

  assert.equal(await isOperator(repo, learnerCtx, defaultConfig), false);
  await assert.rejects(requireOperator(repo, learnerCtx, defaultConfig), /Operator role required/);

  assert.equal(await isOperator(repo, opCtx, defaultConfig), true);
  await assert.doesNotReject(requireOperator(repo, opCtx, defaultConfig));
  assert.deepEqual(
    await requireSessionOwner(repo, opCtx, defaultConfig, { sessionOwnerKey: "iss|b" }, { allowOperator: true }),
    { sessionOwnerKey: "iss|b" },
  );
  await assert.rejects(
    requireSessionOwner(repo, opCtx, defaultConfig, { sessionOwnerKey: "iss|b" }),
    /Session not found/,
  );

  assert.equal(
    await isOperator(repo, { identity: null }, { ...defaultConfig, allowUnauthenticatedLocalMode: true }),
    true,
  );
});

test("runner functions accept configured secret or IAM SigV4 authorization", () => {
  assert.throws(() => requireRunnerAuth("wrong", { identity: null }, defaultConfig), /authorization failed/);
  assert.doesNotThrow(() => requireRunnerAuth("test-runner-secret", { identity: null }, defaultConfig));
  assert.doesNotThrow(() =>
    requireRunnerAuth(undefined, { identity: null, runnerIamAuthorized: true }, defaultConfig),
  );
});

test("session agent token authorizes only the matching, unexpired session", () => {
  const token = "a".repeat(64);
  const now = 1000;
  const session = { agentTokenHash: hashAgentToken(token), agentTokenExpiresAt: now + 60_000 };
  assert.doesNotThrow(() => requireSessionAgent(session, token, now));
  assert.throws(() => requireSessionAgent(session, "b".repeat(64), now), /authorization failed/);
  assert.throws(() => requireSessionAgent(session, "short", now), /authorization failed/);
  assert.throws(() => requireSessionAgent({ ...session, agentTokenExpiresAt: now - 1 }, token, now), /expired/);
  assert.throws(() => requireSessionAgent({}, token, now), /authorization failed/);
  assert.notEqual(hashAgentToken(token), token);
});
