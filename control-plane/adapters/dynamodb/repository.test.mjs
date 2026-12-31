import assert from "node:assert/strict";
import test from "node:test";
import { ExerciseTimeEntity, SessionEntity, SessionStepEntity } from "./entities/index.ts";
import { DynamoDbControlPlaneRepository } from "./repository.ts";
import { MAX_WRITE_ATTEMPTS } from "./writeRetry.ts";

/** A repository on a client that answers each `send` with the next of `answers` (an Error is thrown). */
function setup(...answers) {
  const sent = [];
  const pauses = [];
  const client = {
    send: async (command) => {
      sent.push({ name: command.constructor.name, input: command.input });
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
  const repo = new DynamoDbControlPlaneRepository({ client, tableName: "t", sleep: async (ms) => void pauses.push(ms) });
  return { repo, sent, pauses };
}

const cancelled = (...codes) =>
  Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

const session = {
  _id: "s1",
  labId: "lab1",
  learnerLabel: "Ada",
  ownerSubject: "ada",
  sessionOwnerKey: "cognito|ada",
  status: "requested",
  runner: "kubernetes",
  currentStep: 0,
  ttlSeconds: 3600,
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 3_600_001,
};
const event = { _id: "e1", sessionId: "s1", level: "info", message: "m", createdAt: 1 };
const progress = {
  sessionId: "s1", labId: "lab1", learnerLabel: "Ada", sessionOwnerKey: "cognito|ada", status: "requested",
  startedAt: 1, createdAt: 1, updatedAt: 1,
};
const admission = { session, progress, event, maxActiveSessions: 5 };

test("a transaction that lost a conflict is retried with the same ClientRequestToken", async () => {
  const { repo, sent, pauses } = setup(cancelled("None", "TransactionConflict", "None"), {});
  assert.deepEqual(await repo.requestSessionAtomic(admission), { ok: true, sessionId: "s1" });
  assert.equal(sent.length, 2);
  assert.ok(sent[0].input.ClientRequestToken);
  assert.equal(sent[1].input.ClientRequestToken, sent[0].input.ClientRequestToken);
  assert.equal(pauses.length, 1);

  await repo.requestSessionAtomic(admission);
  assert.notEqual(sent[2].input.ClientRequestToken, sent[0].input.ClientRequestToken, "another write is another token");
});

test("conflict retries are bounded and then surface the error", async () => {
  const { repo, sent, pauses } = setup(cancelled("None", "TransactionConflict"));
  await assert.rejects(repo.requestSessionAtomic(admission), { name: "TransactionCanceledException" });
  assert.equal(sent.length, MAX_WRITE_ATTEMPTS);
  assert.ok(pauses.at(-1) > pauses[0], "the pauses grow");
});

test("single-item updates hit by a transaction are retried; other errors are not", async () => {
  const conflict = Object.assign(new Error("conflict"), { name: "TransactionConflictException" });
  const retried = setup(conflict, {});
  await retried.repo.setUserRole("cognito|ada", "operator", 1).catch(() => undefined);
  assert.equal(retried.sent.length, 2);

  const denied = setup(Object.assign(new Error("no"), { name: "AccessDeniedException" }));
  await assert.rejects(denied.repo.setUserRole("cognito|ada", "operator", 1), { name: "AccessDeniedException" });
  assert.equal(denied.sent.length, 1);
});

test("admission: a failed owner lock and a full quota are told apart, and neither is retried", async () => {
  for (const [codes, reason] of [
    [["ConditionalCheckFailed", "None"], "owner-active"],
    [["None", "ConditionalCheckFailed"], "quota-reached"],
    [["ConditionalCheckFailed", "TransactionConflict"], "owner-active"],
  ]) {
    const { repo, sent } = setup(cancelled(...codes));
    assert.deepEqual(await repo.requestSessionAtomic(admission), { ok: false, reason });
    assert.equal(sent.length, 1);
  }
});

test("reads that decide about writes are strongly consistent reads of the base table", async () => {
  const { repo, sent } = setup({ Items: [] });
  await repo.getSession("s1");
  await repo.getSessionAndSteps("s1");
  await repo.getUserByTokenIdentifier("cognito|ada");
  await repo.getLease("dispatcher");
  await repo.listActiveApprovals("lab1", "dev");
  for (const { input } of sent) {
    assert.equal(input.ConsistentRead, true);
    assert.equal(input.IndexName, undefined);
  }
});

test("a required lease is checked in the transaction that changes the session", async () => {
  const transition = {
    sessionId: "s1",
    expectedStatus: "starting",
    requiredLease: { name: "dispatcher", holder: "leader" },
    patch: { agentTokenHash: "h", updatedAt: 2 },
    event,
  };
  const { repo, sent } = setup({});
  assert.equal(await repo.transitionSession(transition), true);
  const [update, lease] = sent[0].input.TransactItems;
  assert.ok(update.Update.ConditionExpression.includes("#status = "));
  assert.deepEqual(lease.ConditionCheck.ExpressionAttributeValues, { ":leaseHolder": { S: "leader" } });

  assert.equal(await setup(cancelled("ConditionalCheckFailed", "None", "None")).repo.transitionSession(transition), false);
  assert.equal(await setup(cancelled("None", "ConditionalCheckFailed", "None")).repo.transitionSession(transition), false);
  await assert.rejects(setup(cancelled("None", "None", "ConditionalCheckFailed")).repo.transitionSession(transition));
});

test("step navigation starts and stops the exercise timer once, on the session and its progress record", async () => {
  const navigation = {
    sessionId: "s1",
    expectedStatus: "running",
    expectedStep: 0,
    currentStep: 1,
    timestamp: 7,
    startsExercise: true,
    progressPatch: { completedSteps: 0, totalSteps: 1, complete: false, updatedAt: 7 },
  };
  const { repo, sent } = setup({});
  const updates = async (input) => {
    assert.equal(await repo.saveStepNavigation(input), true);
    return sent.at(-1).input.TransactItems.map(({ Update }) => Update.UpdateExpression);
  };
  for (const update of await updates(navigation)) {
    assert.match(update, /exerciseStartedAt = if_not_exists\(exerciseStartedAt, :(ts|now)\)/);
    assert.doesNotMatch(update, /completedAt/);
  }
  const finish = { ...navigation, startsExercise: false, progressPatch: { ...navigation.progressPatch, complete: true } };
  for (const update of await updates(finish)) {
    assert.match(update, /completedAt = if_not_exists\(completedAt, :(ts|now)\)/);
    assert.doesNotMatch(update, /exerciseStartedAt/);
  }
});

test("a step move is only written over the status and step it was planned from", async () => {
  const move = {
    sessionId: "s1",
    expectedStatus: "running",
    expectedStep: 2,
    currentStep: 3,
    timestamp: 7,
    startsExercise: false,
    progressPatch: { completedSteps: 2, totalSteps: 2, complete: true, updatedAt: 7 },
  };
  const { repo, sent } = setup({});
  assert.equal(await repo.saveStepNavigation(move), true);
  assert.equal(await repo.saveStepNavigation({ ...move, expectedStep: undefined }), true);
  const [planned, stepless] = sent.map(({ input }) => input.TransactItems[0].Update);
  assert.match(planned.ConditionExpression, /#status = :expectedStatus AND currentStep = :expectedStep$/);
  assert.deepEqual(planned.ExpressionAttributeValues[":expectedStep"], { N: "2" });
  assert.match(stepless.ConditionExpression, /AND attribute_not_exists\(currentStep\)$/);
  assert.ok(!(":expectedStep" in stepless.ExpressionAttributeValues), "DynamoDB refuses unused values");

  assert.equal(await setup(cancelled("ConditionalCheckFailed", "None")).repo.saveStepNavigation(move), false);
  await assert.rejects(setup(cancelled("None", "ConditionalCheckFailed")).repo.saveStepNavigation(move));
});

test("a step result is only written over the attempt, status and token it was decided on", async () => {
  const step = { sessionId: "s1", ownerSubject: "ada", stepIndex: 1, status: "passed", attempts: 3, createdAt: 1, updatedAt: 2 };
  const result = {
    sessionId: "s1",
    expectedStatus: "running",
    expectedTokenHash: "hash",
    expectedAttempts: 2,
    step,
    event,
    progressPatch: { completedSteps: 1, totalSteps: 1, complete: false, updatedAt: 2 },
  };
  const { repo, sent } = setup({});
  assert.equal(await repo.saveStepResult(result), true);
  assert.equal(await repo.saveStepResult({ ...result, expectedAttempts: undefined }), true);
  const [put, check] = sent[0].input.TransactItems;
  assert.equal(put.Put.ConditionExpression, "attempts = :expectedAttempts");
  assert.deepEqual(put.Put.ExpressionAttributeValues, { ":expectedAttempts": { N: "2" } });
  assert.deepEqual(check.ConditionCheck.ExpressionAttributeValues, {
    ":expectedStatus": { S: "running" },
    ":expectedTokenHash": { S: "hash" },
  });
  assert.equal(sent[1].input.TransactItems[0].Put.ConditionExpression, "attribute_not_exists(attempts)");
  assert.equal(SessionStepEntity.fromItem(put.Put.Item).ownerSubject, "ada", "the stream publisher needs the owner");

  for (const codes of [["ConditionalCheckFailed", "None"], ["None", "ConditionalCheckFailed"]]) {
    assert.equal(await setup(cancelled(...codes, "None", "None")).repo.saveStepResult(result), false);
  }
});

test("an exercise time is written in the transaction that completes the exercise", async () => {
  const time = { ownerKey: "cognito|ada", labId: "lab1", sessionId: "s1", durationMs: 4, completedAt: 9 };
  const finish = {
    sessionId: "s1",
    expectedStatus: "running",
    expectedStep: 1,
    currentStep: 2,
    timestamp: 9,
    startsExercise: false,
    progressPatch: { completedSteps: 1, totalSteps: 1, complete: true, updatedAt: 9 },
    completion: { ownerKey: "cognito|ada", labId: "lab1", completedAt: 9 },
  };
  const { repo, sent } = setup({});
  await repo.saveStepNavigation({ ...finish, exerciseTime: time });
  await repo.saveStepNavigation(finish);
  const [timed, untimed] = sent.map(({ input }) => input.TransactItems.map(({ Put }) => Put?.Item));
  assert.deepEqual(timed.at(-1), ExerciseTimeEntity.toItem(time));
  assert.equal(untimed.length, timed.length - 1);
});

test("a learner's exercise times are a strongly consistent read of every page; local mode reads the index", async () => {
  const time = { ownerKey: "cognito|ada", labId: "lab1", sessionId: "s1", durationMs: 4, completedAt: 9 };
  const second = { ...time, sessionId: "s2" };
  const pages = () => [
    { Items: [ExerciseTimeEntity.toItem(time)], LastEvaluatedKey: { PK: { S: "next" } } },
    { Items: [ExerciseTimeEntity.toItem(second)] },
  ];
  const signedIn = setup(...pages());
  assert.deepEqual(await signedIn.repo.listExerciseTimes("cognito|ada"), [time, second]);
  for (const { input } of signedIn.sent) {
    assert.equal(input.ConsistentRead, true);
    assert.equal(input.IndexName, undefined);
    assert.deepEqual(input.ExpressionAttributeValues, { ":pk": ExerciseTimeEntity.toItem(time).PK, ":prefix": { S: "TIME#" } });
  }
  assert.deepEqual(signedIn.sent[1].input.ExclusiveStartKey, { PK: { S: "next" } });

  const local = setup(...pages());
  assert.deepEqual(await local.repo.listExerciseTimes(null), [time, second]);
  assert.equal(local.sent[0].input.IndexName, "GSI1");
  assert.equal(local.sent[0].input.ConsistentRead, undefined, "an index has no strongly consistent reads");
  assert.deepEqual(local.sent[0].input.ExpressionAttributeValues, { ":pk": ExerciseTimeEntity.toItem(time).GSI1PK });
});

test("replacing approvals moves one pointer and supersedes only approvals that are still active", async () => {
  const newApproval = {
    _id: "a3", labId: "lab1", slug: "demo", environment: "dev", status: "active", approvedAt: 3,
    artifactSha256: "a", artifactKey: "k", artifactSizeBytes: 1, manifestSha256: "m", manifestKey: "mk",
    sourceManifestSha256: "s", schemaVersion: 2,
    runtime: { kind: "terminal", ttlSeconds: 60, workspace: { cwd: "/workspace", user: "learner" }, tabs: ["terminal"], stepCount: 1 },
  };
  const input = { supersedeIds: ["a1", "a2"], labId: "lab1", environment: "dev", newApproval, timestamp: 3 };
  const { repo, sent } = setup({});
  assert.equal(await repo.replaceActiveApprovals(input), true);
  assert.equal(await repo.replaceActiveApprovals({ ...input, supersedeIds: [] }), true);
  const items = sent[0].input.TransactItems;
  assert.equal(items.length, 4);
  for (const { Update } of items.slice(0, 2)) assert.equal(Update.ConditionExpression, "#status = :active");
  assert.equal(items[3].Put.ConditionExpression, "attribute_not_exists(PK) OR approvalId IN (:prev0, :prev1)");
  assert.equal(sent[1].input.TransactItems.at(-1).Put.ConditionExpression, "attribute_not_exists(PK)");
  assert.deepEqual(
    [items[3].Put.Item.PK, items[3].Put.Item.SK],
    [sent[1].input.TransactItems.at(-1).Put.Item.PK, sent[1].input.TransactItems.at(-1).Put.Item.SK],
    "one pointer per scenario and environment",
  );
  assert.equal(await setup(cancelled("None", "None", "None", "ConditionalCheckFailed")).repo.replaceActiveApprovals(input), false);
});

test("a sign-in without a verified email keeps the stored one", async () => {
  const { repo, sent } = setup({ Attributes: undefined });
  await repo
    .upsertUser({ tokenIdentifier: "cognito|ada", subject: "ada", displayName: "Ada", timestamp: 1, newUserId: "u1" })
    .catch(() => undefined);
  assert.doesNotMatch(sent[0].input.UpdateExpression, /email|imageUrl|REMOVE/);
});

test("the live work-queue key does not depend on the status", () => {
  const key = (status) => SessionEntity.toItem({ ...session, status }).GSI2SK;
  assert.deepEqual(key("starting"), key("requested"));
  assert.deepEqual(key("running"), key("requested"));
});
