import assert from "node:assert/strict";
import test from "node:test";
import { createControlPlane } from "./index.ts";
import { InMemoryControlPlaneRepository } from "../adapters/dynamodb/inMemoryRepository.ts";
import { createHttpRouter } from "../adapters/http/router.ts";
import { extractInvalidations, processStreamBatch } from "../adapters/events/streamPublisher.ts";
import { generateSortableId } from "../domain/ids.ts";
import { readExerciseTimer } from "../../src/lib/exerciseTimer.ts";

const SECRET = "runner-secret-for-tests";
const HOUR = 3600_000;
const learner = (name, extra = {}) => ({
  identity: {
    subject: name,
    issuer: "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_test",
    tokenIdentifier: `cognito|${name}`,
    ...extra,
  },
});
const anon = { identity: null };

async function setup({
  steps = [{ title: "One", content: "1", verify: "scripts/v.sh" }],
  allowUnauthenticatedLocalMode = false,
  hostedEnvironment = "local",
  maxActiveSessions = 5,
} = {}) {
  let clockMs = Date.now();
  const repo = new InMemoryControlPlaneRepository();
  const config = {
    allowUnauthenticatedLocalMode,
    hostedEnvironment,
    runnerSharedSecret: SECRET,
    maxActiveSessions,
  };
  const app = createControlPlane({ repo, config, clock: { now: () => clockMs } });
  const lab = await repo.upsertLabBySlug({
    slug: "demo",
    title: "Demo",
    summary: "",
    status: "active",
    difficulty: 1,
    tags: [],
    manifestVersion: 2,
    area: "git",
    kind: "terminal",
    sourceDir: "git/demo",
    tabs: ["terminal"],
    steps,
    updatedAt: 1,
    newLabId: generateSortableId(1),
    timestamp: 1,
  });

  const addSession = async (fields = {}) => {
    const id = generateSortableId(clockMs);
    const status = fields.status ?? "running";
    const session = {
      _id: id,
      labId: lab._id,
      learnerLabel: "x",
      sessionOwnerKey: "cognito|ada",
      status,
      runner: "kubernetes",
      currentStep: 0,
      ttlSeconds: 3600,
      createdAt: clockMs,
      updatedAt: clockMs,
      expiresAt: clockMs + HOUR,
      ...fields,
    };
    repo.sessions.set(id, structuredClone(session));
    repo.progress.set(id, {
      sessionId: id,
      labId: session.labId,
      learnerLabel: session.learnerLabel,
      sessionOwnerKey: session.sessionOwnerKey,
      status: session.status,
      startedAt: session.createdAt,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    });
    if (["requested", "starting", "running", "checking", "passed", "failed", "stopping"].includes(status)) {
      if (session.sessionOwnerKey) repo.activeOwnerLocks.set(session.sessionOwnerKey, id);
      repo.activeSessionCount += 1;
    }
    return id;
  };

  return {
    repo,
    app,
    config,
    labId: lab._id,
    addSession,
    get: (id) => repo.getSession(id),
    advanceClock: (ms) => {
      clockMs += ms;
    },
    setClock: (ms) => {
      clockMs = ms;
    },
  };
}

test("active-session limit enforces global cap even behind a long history", async () => {
  const { app, labId, addSession } = await setup();
  for (let i = 0; i < 5; i += 1) await addSession({ sessionOwnerKey: `cognito|old${i}` });
  for (let i = 0; i < 210; i += 1) await addSession({ sessionOwnerKey: "cognito|other", status: "stopped", cleanedAt: 1 });
  await assert.rejects(
    app.sessions.request(learner("new"), { labId, learnerLabel: "new" }),
    /Session limit reached \(5/,
  );
});

test("one active session per learner; a new one is allowed once it ends", async () => {
  const { app, labId } = await setup();
  const ada = learner("ada");
  const id = await app.sessions.request(ada, { labId, learnerLabel: "ada" });
  assert.match(id, /^[a-z0-9]{10,64}$/, "session ID matches gateway pattern");
  await assert.rejects(app.sessions.request(ada, { labId, learnerLabel: "ada" }), /already active/);
  await app.sessions.stop(ada, { sessionId: id });
  await app.sessions.markCleaned(anon, { runnerSecret: SECRET, sessionId: id, summary: "deleted" });
  const id2 = await app.sessions.request(ada, { labId, learnerLabel: "ada" });
  assert.notEqual(id2, id);
});

test("listForDispatcher returns un-cleaned ended sessions and never offers an expired one for launch", async () => {
  const { app, addSession } = await setup();
  for (let i = 0; i < 120; i += 1) await addSession({ status: "stopped", cleanedAt: 1 });
  const pending = await addSession({ status: "errored" });
  const fresh = await addSession({ status: "requested" });
  const late = await addSession({ status: "requested", expiresAt: Date.now() - 1000 });
  const work = await app.sessions.listForDispatcher(anon, { runnerSecret: SECRET });
  assert.deepEqual(work.cleanup.map((s) => s._id), [pending]);
  assert.deepEqual(work.startable.map(({ session }) => session._id), [fresh]);
  assert.deepEqual(work.expired.map((s) => s._id), [late]);
  assert.equal(work.active.length, 2);
});

test("agent tokens go only to the lease holder and only while starting", async () => {
  const { app, repo, addSession } = await setup();
  const id = await addSession({ status: "requested" });
  const issue = (leaseHolder) =>
    app.sessions.issueAgentToken(anon, { runnerSecret: SECRET, sessionId: id, leaseHolder });
  await app.runners.acquireLease(anon, { runnerSecret: SECRET, name: "dispatcher", holder: "leader", ttlMs: 60_000 });
  await assert.rejects(issue("leader"), /requested session/);
  await app.sessions.markStarting(anon, { runnerSecret: SECRET, sessionId: id });
  await assert.rejects(issue("stalled"), /without the dispatcher lease/);
  assert.equal((await issue("leader")).token.length, 64);
  // Lease expired, nobody else took over.
  repo.leases.get("dispatcher").expiresAt = 0;
  assert.equal((await issue("leader")).token.length, 64);
  await assert.rejects(issue("stalled"), /without the dispatcher lease/);
  await app.sessions.markRunning(anon, { runnerSecret: SECRET, sessionId: id });
  await assert.rejects(issue("leader"), /running session/);
});

test("startup clock starts at claim and later metadata writes do not move it", async () => {
  const { app, addSession, get, advanceClock } = await setup();
  const id = await addSession({ status: "requested" });
  await app.sessions.markStarting(anon, { runnerSecret: SECRET, sessionId: id });
  const { startingAt } = await get(id);
  assert.equal(typeof startingAt, "number");
  advanceClock(50);
  await app.sessions.updateRunnerMetadata(anon, { runnerSecret: SECRET, sessionId: id, podName: "llp-x" });
  const session = await get(id);
  assert.equal(session.startingAt, startingAt);
  assert.ok(session.updatedAt > startingAt);
});

test("sweep: with no dispatcher, stopping session frees the slot while staying in cleanup queue", async () => {
  const { app, repo, labId, addSession, get } = await setup();
  const longAgo = Date.now() - HOUR;
  const id = await addSession({ status: "stopping", cleanupRequestedAt: longAgo, updatedAt: longAgo });
  await app.runners.heartbeat(anon, { runnerSecret: SECRET, runner: "kubernetes", runnerId: "d", pollMs: 3000 });
  await app.sessions.sweep();
  assert.equal((await get(id)).status, "stopping");
  for (const hb of repo.heartbeats.values()) hb.lastSeenAt = longAgo;
  await app.sessions.sweep();
  assert.equal((await get(id)).status, "stopped");
  // Learner slot and quota are freed immediately so a new session can be requested.
  await app.sessions.request(learner("ada"), { labId, learnerLabel: "ada" });
  const work = await app.sessions.listForDispatcher(anon, { runnerSecret: SECRET });
  assert.deepEqual(work.cleanup.map((s) => s._id), [id]);
});

test("sweep: a session that never started records when it failed", async () => {
  const { app, addSession, get, advanceClock } = await setup();
  const id = await addSession({ status: "requested" });
  advanceClock(HOUR / 2);
  await app.sessions.sweep();
  const session = await get(id);
  assert.equal(session.status, "errored");
  assert.equal(session.stoppedAt, session.updatedAt);
});

test("learner moves step pointer only while workspace is up and unexpired", async () => {
  const { app, addSession } = await setup({ steps: [] });
  const ada = learner("ada");
  for (const fields of [{ status: "starting" }, { status: "stopping" }, { status: "expired" }, { expiresAt: Date.now() - 1 }]) {
    const sessionId = await addSession(fields);
    await assert.rejects(app.steps.setCurrentStep(ada, { sessionId, step: 1 }), /not running/);
  }
  assert.equal(await app.steps.setCurrentStep(ada, { sessionId: await addSession(), step: 1 }), 1);
  const foreign = await addSession({ sessionOwnerKey: "cognito|bob" });
  await assert.rejects(app.steps.setCurrentStep(ada, { sessionId: foreign, step: 1 }), /Session not found/);
});

test("exercise timer runs from the first START to the first completion", async () => {
  const { app, repo, addSession, get, advanceClock } = await setup({ steps: [{ title: "Look around", content: "1" }] });
  const ada = learner("ada");
  const sessionId = await addSession();
  const goTo = async (step) => {
    advanceClock(1_000);
    await app.steps.setCurrentStep(ada, { sessionId, step });
    return await get(sessionId);
  };

  const started = await goTo(1);
  assert.equal(started.exerciseStartedAt, started.updatedAt);
  assert.equal(started.completedAt, undefined);
  await goTo(0);
  assert.equal((await goTo(1)).exerciseStartedAt, started.exerciseStartedAt, "START after BACK does not restart it");

  const finished = await goTo(2);
  assert.equal(finished.completedAt - finished.exerciseStartedAt, 3_000);
  await goTo(1);
  const again = await goTo(2);
  assert.equal(again.completedAt, finished.completedAt, "finishing again does not extend it");

  const progress = await repo.getProgressBySession(sessionId);
  assert.equal(progress.exerciseStartedAt, started.exerciseStartedAt);
  assert.equal(progress.completedAt, finished.completedAt);
  const [listed] = await app.sessions.list(ada);
  assert.equal(listed.exerciseStartedAt, started.exerciseStartedAt, "the learner's page can show it");
});

test("playgrounds, and sessions already past START, get no exercise timer", async () => {
  const ada = learner("ada");
  const playground = await setup({ steps: [] });
  const playgroundId = await playground.addSession();
  await playground.app.steps.setCurrentStep(ada, { sessionId: playgroundId, step: 1 });
  assert.equal((await playground.get(playgroundId)).exerciseStartedAt, undefined);

  // Started before the timer existed: a start time now would report too short a time.
  const lab = await setup({ steps: [{ title: "One", content: "1" }, { title: "Two", content: "2" }] });
  const oldId = await lab.addSession({ currentStep: 1 });
  await lab.app.steps.setCurrentStep(ada, { sessionId: oldId, step: 2 });
  assert.equal((await lab.get(oldId)).exerciseStartedAt, undefined);
  // Finished, then back to the intro: START again is not the first START.
  for (const step of [3, 0, 1, 2, 3]) await lab.app.steps.setCurrentStep(ada, { sessionId: oldId, step });
  assert.equal((await lab.get(oldId)).exerciseStartedAt, undefined);
  assert.equal((await lab.repo.getProgressBySession(oldId)).exerciseStartedAt, undefined);

  // Back on the intro unfinished, with a recorded check.
  const checked = await setup();
  const { sessionId, record } = await runningSession(checked);
  await record(false);
  await checked.app.steps.setCurrentStep(ada, { sessionId, step: 1 });
  assert.equal((await checked.get(sessionId)).exerciseStartedAt, undefined);
});

test("a failed attempt keeps its time when the environment is cleaned up later", async () => {
  const { app, addSession, get, advanceClock } = await setup();
  const sessionId = await addSession();
  await app.steps.setCurrentStep(learner("ada"), { sessionId, step: 1 });
  advanceClock(10_000);
  await app.sessions.markErrored(anon, { runnerSecret: SECRET, sessionId, message: "pod is gone" });
  const elapsed = async () => readExerciseTimer(await get(sessionId), Number.MAX_SAFE_INTEGER);
  assert.deepEqual(await elapsed(), { state: "stopped", elapsedMs: 10_000 });
  advanceClock(30_000);
  await app.sessions.markCleaned(anon, { runnerSecret: SECRET, sessionId, summary: "deleted" });
  assert.deepEqual(await elapsed(), { state: "stopped", elapsedMs: 10_000 });
  assert.equal((await get(sessionId)).cleanupDurationMs, 30_000);
});

test("exerciseTimes gives each learner their own fastest and average over completed attempts", async () => {
  const { app, repo, labId, addSession, advanceClock } = await setup({ steps: [{ title: "One", content: "1" }] });
  const attempt = async (name, seconds, finish = true) => {
    const sessionId = await addSession({ sessionOwnerKey: `cognito|${name}` });
    await app.steps.setCurrentStep(learner(name), { sessionId, step: 1 });
    advanceClock(seconds * 1_000);
    if (finish) await app.steps.setCurrentStep(learner(name), { sessionId, step: 2 });
  };
  await attempt("ada", 60);
  await attempt("ada", 20);
  await attempt("ada", 5, false);
  await attempt("bob", 10);

  assert.deepEqual(await app.progress.exerciseTimes(learner("ada")), [
    { labId, completions: 2, fastestMs: 20_000, averageMs: 40_000 },
  ]);
  assert.deepEqual(await app.progress.exerciseTimes(learner("bob")), [
    { labId, completions: 1, fastestMs: 10_000, averageMs: 10_000 },
  ]);
  assert.deepEqual(await app.progress.exerciseTimes(learner("eve")), []);
  await assert.rejects(app.progress.exerciseTimes(anon), /Authentication required/);

  const localApp = createControlPlane({
    repo,
    config: { allowUnauthenticatedLocalMode: true, hostedEnvironment: "local", runnerSharedSecret: SECRET, maxActiveSessions: 5 },
  });
  assert.deepEqual(await localApp.progress.exerciseTimes(anon), [
    { labId, completions: 3, fastestMs: 10_000, averageMs: 30_000 },
  ]);
});

test("an attempt counts once in exerciseTimes, and only when it was timed", async () => {
  const { app, repo, labId, addSession, advanceClock } = await setup({ steps: [{ title: "One", content: "1" }] });
  const ada = learner("ada");
  const visit = async (sessionId, ...steps) => {
    for (const step of steps) {
      advanceClock(1_000);
      await app.steps.setCurrentStep(ada, { sessionId, step });
    }
  };
  await visit(await addSession({ currentStep: 1 }), 2);
  assert.deepEqual(await app.progress.completedLabs(ada), [labId]);
  assert.deepEqual(await app.progress.exerciseTimes(ada), [], "begun before the timer existed");

  await visit(await addSession(), 1, 2, 1, 2);
  const once = [{ labId, completions: 1, fastestMs: 1_000, averageMs: 1_000 }];
  assert.deepEqual(await app.progress.exerciseTimes(ada), once, "BACK and finishing again adds nothing");

  repo.labs.get(labId).steps = [];
  await visit(await addSession(), 1);
  assert.deepEqual(await app.progress.exerciseTimes(ada), once, "a playground is not timed");
});

test("completedLabs keeps old completions behind any history, per learner and in local mode", async () => {
  const { app, repo, labId } = await setup({ steps: [] });
  const busy = await repo.upsertLabBySlug({
    slug: "busy", title: "Busy", summary: "", status: "active", difficulty: 1, tags: [],
    manifestVersion: 2, area: "git", kind: "terminal", sourceDir: "git/busy", tabs: ["terminal"], steps: [],
    updatedAt: 1, newLabId: generateSortableId(2), timestamp: 1,
  });
  repo.completions.set("cognito|ada", new Set([labId, busy._id]));
  assert.deepEqual(await app.progress.completedLabs(learner("ada")), [labId, busy._id]);
  assert.deepEqual(await app.progress.completedLabs(learner("bob")), []);

  const localApp = createControlPlane({
    repo,
    config: { allowUnauthenticatedLocalMode: true, hostedEnvironment: "local", runnerSharedSecret: SECRET, maxActiveSessions: 5 },
  });
  assert.deepEqual(await localApp.progress.completedLabs(anon), [labId, busy._id]);
});

test("passed step stays passed on later failure, and idempotencyKey prevents double-counting", async () => {
  const { app, addSession } = await setup();
  const ada = learner("ada");
  const sessionId = await addSession({ status: "starting" });
  const { token } = await app.sessions.issueAgentToken(anon, { runnerSecret: SECRET, sessionId });
  await app.sessions.markRunning(anon, { runnerSecret: SECRET, sessionId });
  await app.steps.setCurrentStep(ada, { sessionId, step: 1 });

  const record = (passed, output, idempotencyKey) =>
    app.steps.recordStepResult({ sessionToken: token, sessionId, stepIndex: 1, passed, output, idempotencyKey });
  const step = async () => (await app.steps.listForSession(ada, { sessionId })).results[0];

  await record(false, "not yet", "k1");
  await record(false, "not yet", "k1"); // idempotent retry
  assert.equal((await step()).attempts, 1);
  assert.equal((await step()).status, "failed");
  await assert.rejects(app.steps.setCurrentStep(ada, { sessionId, step: 2 }), /not been verified/);

  await record(true, "", "k2");
  await record(false, "undone by step 2", "k3");
  const { status, output, attempts } = await step();
  assert.deepEqual({ status, output, attempts }, { status: "passed", output: "", attempts: 3 });
  assert.equal(await app.steps.setCurrentStep(ada, { sessionId, step: 2 }), 2);
});

test("in-flight check at Stop or TTL records result; after cleanup or expiry it fails", async () => {
  for (const mode of ["stopping", "ttl"]) {
    const { app, addSession } = await setup();
    const sessionId = await addSession({ status: "starting" });
    const { token } = await app.sessions.issueAgentToken(anon, { runnerSecret: SECRET, sessionId });
    await app.sessions.markRunning(anon, { runnerSecret: SECRET, sessionId });
    if (mode === "stopping") {
      await app.sessions.stop(learner("ada"), { sessionId });
    } else {
      const s = await app.sessions.listForDispatcher(anon, { runnerSecret: SECRET });
      void s;
    }
    const report = () => app.steps.recordStepResult({ sessionToken: token, sessionId, stepIndex: 1, passed: true });
    assert.equal((await report()).completedSteps, 1);
    if (mode === "stopping") {
      await app.sessions.markCleaned(anon, { runnerSecret: SECRET, sessionId, summary: "gone" });
    } else {
      await app.sessions.markExpired(anon, { runnerSecret: SECRET, sessionId });
    }
    await assert.rejects(report(), /authorization failed/);
  }
});

test("signed-in learner label comes from identity, and PublicSession strips podIp and agentTokenHash (ADR 0003)", async () => {
  const { app, labId } = await setup();
  const ada = learner("ada", { name: "Ada L", email: "ada@example.test" });
  const id = await app.sessions.request(ada, { labId, learnerLabel: "spoofed" });
  await app.sessions.markStarting(anon, { runnerSecret: SECRET, sessionId: id });
  await app.sessions.issueAgentToken(anon, { runnerSecret: SECRET, sessionId: id });
  await app.sessions.updateRunnerMetadata(anon, {
    runnerSecret: SECRET,
    sessionId: id,
    routeId: "r".repeat(24),
    podIp: "10.0.0.9",
    agentPort: 7000,
  });
  const list = await app.sessions.list(ada);
  assert.equal(list[0].learnerLabel, "Ada L");
  assert.equal("podIp" in list[0], false, "podIp must never leak to browser");
  assert.equal("agentTokenHash" in list[0], false, "agentTokenHash must never leak to browser");
  assert.equal("agentTokenExpiresAt" in list[0], false);
});

test("workspaceAccess bootstrap is single-use, persists rejection audit events, resolves routes, and revokes on stop", async () => {
  const { app, labId } = await setup();
  const ada = learner("ada");
  const id = await app.sessions.request(ada, { labId, learnerLabel: "ada" });
  const routeId = "r".repeat(24);
  await app.sessions.markStarting(anon, { runnerSecret: SECRET, sessionId: id });
  await app.sessions.updateRunnerMetadata(anon, {
    runnerSecret: SECRET,
    sessionId: id,
    routeId,
    podIp: "10.0.1.7",
    agentPort: 7000,
  });
  await app.sessions.markRunning(anon, { runnerSecret: SECRET, sessionId: id, workspaceUrl: `http://ws-${routeId}.lab.localhost:8080` });

  const resolved = await app.workspaceAccess.resolveRoute(anon, { runnerSecret: SECRET, routeId });
  assert.equal(resolved.usable, true);
  assert.equal(resolved.podIp, "10.0.1.7");

  const bundle = await app.workspaceAccess.issueBootstrap(ada, { sessionId: id });
  const first = await app.workspaceAccess.consumeBootstrap(anon, {
    runnerSecret: SECRET,
    code: bundle.codes.workspace,
    routeId,
    scope: "workspace",
  });
  assert.equal(first.ok, true);

  // Second consumption fails cleanly and persists an audit event
  const second = await app.workspaceAccess.consumeBootstrap(anon, {
    runnerSecret: SECRET,
    code: bundle.codes.workspace,
    routeId,
    scope: "workspace",
  });
  assert.deepEqual(second, { ok: false, reason: "consumed" });
  const { events } = await app.sessions.getWithEvents(ada, { sessionId: id });
  assert.ok(events.some((e) => e.message.includes("Bootstrap rejected (consumed)")));

  const valid = await app.workspaceAccess.checkGrant(anon, {
    runnerSecret: SECRET,
    grantId: first.grantId,
    verifier: first.verifier,
    routeId,
    scope: "workspace",
  });
  assert.equal(valid.ok, true);

  await app.sessions.stop(ada, { sessionId: id });
  const afterStop = await app.workspaceAccess.checkGrant(anon, {
    runnerSecret: SECRET,
    grantId: first.grantId,
    verifier: first.verifier,
    routeId,
    scope: "workspace",
  });
  assert.equal(afterStop.ok, false);
});

test("HTTP router enforces auth, blocks internal admin paths, and serves ACL runner calls", async () => {
  const { app } = await setup();
  const router = createHttpRouter({
    app,
    jwtVerifier: {
      verifyBearer: async (token) =>
        token === "valid-ada"
          ? { subject: "ada", issuer: "https://cognito.test", tokenIdentifier: "cognito|ada", name: "Ada" }
          : null,
    },
    corsOrigin: (origin) => (origin === "https://app.example.com" ? origin : undefined),
  });

  // Internal admin operations must never be reachable via HTTP
  for (const forbidden of ["users:grantOperator", "labs:seedCatalogInternal", "scenarioArtifacts:approve", "sessions:sweep"]) {
    const resp = await router({
      method: "POST",
      path: "/api/mutation",
      headers: { authorization: "Bearer valid-ada" },
      body: JSON.stringify({ path: forbidden, args: {} }),
    });
    assert.equal(resp.statusCode, 404, `${forbidden} must not be exposed on HTTP`);
  }

  // Authenticated browser call works with CORS allowlist
  const syncResp = await router({
    method: "POST",
    path: "/api/v1/mutation",
    headers: { authorization: "Bearer valid-ada", origin: "https://app.example.com" },
    body: JSON.stringify({ path: "users:syncCurrent", args: {} }),
  });
  assert.equal(syncResp.statusCode, 200);
  assert.equal(syncResp.headers["access-control-allow-origin"], "https://app.example.com");
  const parsed = JSON.parse(syncResp.body);
  assert.equal(parsed.status, "success");
  assert.equal(parsed.value.displayName, "Ada");
});

test("CDC stream publisher extracts safe invalidations and reports partial batch failures", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const published = [];
  const heartbeat = (n) => ({
    eventID: `evt-${n}`,
    eventName: "INSERT",
    dynamodb: {
      SequenceNumber: `${n}00`,
      NewImage: { Type: { S: "RunnerHeartbeat" }, runnerId: { S: "d1" }, lastSeenAt: { N: "99" } },
    },
  });
  const sessionRecord = {
    eventID: "evt-1",
    eventName: "MODIFY",
    dynamodb: {
      SequenceNumber: "100",
      NewImage: {
        Type: { S: "Session" },
        sessionId: { S: "s1" },
        status: { S: "running" },
        ownerSubject: { S: "sub-1" },
        podIp: { S: "10.0.0.99" },
        agentTokenHash: { S: "secret-hash" },
        updatedAt: { N: "12345" },
      },
    },
  };
  const invalidations = extractInvalidations(sessionRecord);
  assert.equal(invalidations.length, 2);
  for (const inv of invalidations) {
    assert.ok(!inv.events[0].includes("10.0.0.99"), "podIp must never appear in AppSync events");
    assert.ok(!inv.events[0].includes("secret-hash"), "agentTokenHash must never appear in AppSync events");
  }

  const failures = await processStreamBatch(
    [sessionRecord, heartbeat("2"), { ...sessionRecord, dynamodb: { ...sessionRecord.dynamodb, SequenceNumber: "300" } }],
    {
      httpDomain: "example.appsync-api.us-east-2.amazonaws.com",
      region: "us-east-2",
      publish: async ({ channel }) => {
        if (channel.includes("runners")) throw new Error("appsync 503");
        published.push(channel);
      },
    },
  );
  assert.deepEqual(failures, { batchItemFailures: [{ itemIdentifier: "200" }] }, "the sequence number, not the event id");
  assert.equal(published.length, 2, "records after the failed one are left to the retry");

  const unnumbered = heartbeat("3");
  delete unnumbered.dynamodb.SequenceNumber;
  await assert.rejects(
    processStreamBatch([unnumbered], {
      httpDomain: "example.appsync-api.us-east-2.amazonaws.com",
      region: "us-east-2",
      publish: async () => {
        throw new Error("appsync 503");
      },
    }),
    /appsync 503/,
    "without a sequence number the whole batch fails",
  );
});

test("step invalidations go to the owner's channel, and nowhere without an owner", () => {
  const image = { Type: { S: "SessionStep" }, sessionId: { S: "s1" }, stepIndex: { N: "1" }, status: { S: "passed" }, output: { S: "learner output" } };
  const [invalidation, ...rest] = extractInvalidations({ dynamodb: { NewImage: { ...image, ownerSubject: { S: "ada" } } } });
  assert.equal(rest.length, 0);
  assert.equal(invalidation.channel, "/default/owner/ada/steps");
  assert.ok(!invalidation.events[0].includes("learner output"));
  assert.deepEqual(extractInvalidations({ dynamodb: { NewImage: image } }), []);
});

/** Runs `interfere` once, right before the first call of `repo[method]`. */
function interfereBefore(repo, method, interfere) {
  const original = repo[method].bind(repo);
  let done = false;
  repo[method] = async (...args) => {
    if (!done) {
      done = true;
      await interfere();
    }
    return await original(...args);
  };
}

async function runningSession(context) {
  const sessionId = await context.addSession({ status: "starting", ownerSubject: "ada" });
  const { token } = await context.app.sessions.issueAgentToken(anon, { runnerSecret: SECRET, sessionId });
  await context.app.sessions.markRunning(anon, { runnerSecret: SECRET, sessionId });
  const record = (passed, extra = {}) =>
    context.app.steps.recordStepResult({ sessionToken: token, sessionId, stepIndex: 1, passed, ...extra });
  return { sessionId, token, record };
}

test("a stop that races the dispatcher's markStarting still stops the session", async () => {
  const { app, repo, addSession, get } = await setup();
  const sessionId = await addSession({ status: "requested" });
  interfereBefore(repo, "transitionSession", () => {
    repo.sessions.get(sessionId).status = "starting";
  });
  await app.sessions.stop(learner("ada"), { sessionId });
  assert.equal((await get(sessionId)).status, "stopping");
});

test("a stop gives up with a conflict when the session never holds still, and accepts one that already ended", async () => {
  const { app, repo, addSession } = await setup();
  const busy = await addSession({ status: "running" });
  repo.transitionSession = async () => false;
  await assert.rejects(app.sessions.stop(learner("ada"), { sessionId: busy }), { code: "CONFLICT" });

  const ended = await addSession({ status: "running" });
  repo.transitionSession = async () => {
    repo.sessions.get(ended).status = "expired";
    return false;
  };
  await app.sessions.stop(learner("ada"), { sessionId: ended });
});

test("a FINISH that races BACK in another tab does not complete the exercise", async () => {
  const { app, repo, addSession, get } = await setup({ steps: [{ title: "Look around", content: "1" }] });
  const ada = learner("ada");
  const sessionId = await addSession();
  const goTo = (step) => app.steps.setCurrentStep(ada, { sessionId, step });
  await goTo(1);
  interfereBefore(repo, "saveStepNavigation", () => goTo(0));
  await assert.rejects(goTo(2), /completed in order/);
  const session = await get(sessionId);
  assert.equal(session.currentStep, 0);
  assert.equal(session.completedAt, undefined);
  assert.deepEqual(await repo.listCompletedLabIds("cognito|ada"), []);
});

test("a double START is harmless, also on a session without a stored step", async () => {
  for (const currentStep of [0, undefined]) {
    const { app, repo, addSession, get, advanceClock } = await setup();
    const sessionId = await addSession({ currentStep });
    const start = () => app.steps.setCurrentStep(learner("ada"), { sessionId, step: 1 });
    let first;
    interfereBefore(repo, "saveStepNavigation", async () => {
      await start();
      first = await get(sessionId);
      advanceClock(1_000);
    });
    assert.equal(await start(), 1);
    const session = await get(sessionId);
    assert.equal(session.currentStep, 1);
    assert.equal(session.exerciseStartedAt, first.exerciseStartedAt);
  }
});

test("a step move that keeps losing says so; one that races a stop says the session is not running", async () => {
  const { app, repo, addSession } = await setup();
  const ada = learner("ada");
  const sessionId = await addSession();
  const start = () => app.steps.setCurrentStep(ada, { sessionId, step: 1 });
  interfereBefore(repo, "saveStepNavigation", () => app.sessions.stop(ada, { sessionId }));
  await assert.rejects(start(), /not running/);

  repo.sessions.get(sessionId).status = "running";
  repo.saveStepNavigation = async () => false;
  await assert.rejects(start(), { code: "CONFLICT", message: /another tab/ });
});

test("a failure that races a pass does not overwrite it, and both attempts count", async () => {
  const context = await setup();
  const { sessionId, record } = await runningSession(context);
  interfereBefore(context.repo, "saveStepResult", () => record(true, { output: "ok" }));
  await record(false, { output: "late failure" });
  const { results } = await context.app.steps.listForSession(learner("ada"), { sessionId });
  assert.deepEqual(
    results.map(({ status, attempts, output }) => ({ status, attempts, output })),
    [{ status: "passed", attempts: 2, output: "ok" }],
  );
  assert.equal(context.repo.steps.get(sessionId).get(1).ownerSubject, "ada");
});

test("a result that races the cleanup is refused, not recorded on an ended session", async () => {
  const context = await setup();
  const { sessionId, record } = await runningSession(context);
  interfereBefore(context.repo, "saveStepResult", () =>
    context.app.sessions.markExpired(anon, { runnerSecret: SECRET, sessionId }),
  );
  await assert.rejects(record(true), /authorization failed/);
  assert.equal(context.repo.steps.get(sessionId)?.size ?? 0, 0);
});

test("an agent token is not issued when the lease moves between the check and the write", async () => {
  const { app, repo, addSession, get } = await setup();
  const sessionId = await addSession({ status: "starting" });
  await app.runners.acquireLease(anon, { runnerSecret: SECRET, name: "dispatcher", holder: "old", ttlMs: 60_000 });
  interfereBefore(repo, "transitionSession", () => {
    repo.leases.get("dispatcher").holder = "new";
  });
  await assert.rejects(
    app.sessions.issueAgentToken(anon, { runnerSecret: SECRET, sessionId, leaseHolder: "old" }),
    { code: "CONFLICT" },
  );
  assert.equal((await get(sessionId)).agentTokenHash, undefined);
});

test("listForDispatcher decides on the base rows, not on what a stale index says", async () => {
  const { app, repo, addSession } = await setup();
  const stale = await repo.getSession(await addSession({ status: "requested" }));
  repo.sessions.get(stale._id).status = "stopping";
  const ghost = { ...stale, _id: "ghost" };
  repo.listActiveSessions = async () => [stale, ghost];
  const work = await app.sessions.listForDispatcher(anon, { runnerSecret: SECRET });
  assert.deepEqual(work.startable, []);
  assert.deepEqual(work.cleanup.map(({ _id }) => _id), [stale._id]);
  assert.deepEqual(work.active.map(({ sessionId, status }) => [sessionId, status]), [[stale._id, "stopping"]]);
});

test("concurrent approvals leave one active approval", async () => {
  const { repo, app, labId } = await setup({ hostedEnvironment: "dev" });
  const approval = (digit) => {
    const sha = digit.repeat(64);
    return {
      slug: "demo", environment: "dev", schemaVersion: 2, artifactSizeBytes: 10,
      artifactSha256: sha, artifactKey: `scenarios/demo/bundles/sha256/${sha}.tar`,
      manifestSha256: sha, manifestKey: `scenarios/demo/manifests/sha256/${sha}.json`,
      sourceManifestSha256: sha,
      runtime: {
        kind: "terminal", ttlSeconds: 3600, stepCount: 1, tabs: ["terminal"],
        workspace: { cwd: "/workspace", user: "learner" },
      },
    };
  };
  interfereBefore(repo, "replaceActiveApprovals", () => app.scenarioArtifacts.approve(approval("a")));
  const id = await app.scenarioArtifacts.approve(approval("b"));
  const active = await repo.listActiveApprovals(labId, "dev");
  assert.deepEqual(active.map(({ _id, artifactSha256 }) => [_id, artifactSha256]), [[id, "b".repeat(64)]]);
  assert.equal(repo.approvals.size, 2, "the superseded approval stays as history");

  repo.replaceActiveApprovals = async () => false;
  await assert.rejects(app.scenarioArtifacts.approve(approval("c")), { code: "CONFLICT" });
});

test("one session that cannot be swept does not keep the others from expiring", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { app, repo, addSession, get } = await setup();
  const past = Date.now() - HOUR;
  const broken = await addSession({ sessionOwnerKey: "cognito|a", expiresAt: past - 1 });
  const fine = await addSession({ sessionOwnerKey: "cognito|b", expiresAt: past });
  const original = repo.transitionSession.bind(repo);
  repo.transitionSession = async (input) => {
    if (input.sessionId === broken) throw new Error("bad row");
    return await original(input);
  };
  const result = await app.sessions.sweep();
  assert.equal(result.expired, 1);
  assert.equal(result.failed, 1);
  assert.equal((await get(fine)).status, "expired");
  assert.equal(logged.mock.calls[0].arguments[1].sessionId, broken);
});

test("session events reach the browser without the runner's raw metadata", async () => {
  const { app, addSession } = await setup();
  const sessionId = await addSession({ status: "starting" });
  await app.sessions.markErrored(anon, { runnerSecret: SECRET, sessionId, message: "failed", raw: { podIp: "10.0.0.9" } });
  const { events } = await app.sessions.getWithEvents(learner("ada"), { sessionId });
  assert.equal(events[0].message, "failed");
  assert.ok(events.every((event) => !("metadata" in event)));
});

test("a request with an access token only is labelled with the stored account name", async () => {
  const { app, labId, get } = await setup();
  await app.users.syncCurrent(learner("ada", { name: "Ada L" }));
  const sessionId = await app.sessions.request(learner("ada"), { labId, learnerLabel: "spoofed" });
  assert.equal((await get(sessionId)).learnerLabel, "Ada L");
});

test("signing in without profile claims keeps the stored name and email", async () => {
  const { app } = await setup();
  await app.users.syncCurrent(learner("ada", { name: "Ada L", email: "ada@example.test" }));
  const user = await app.users.syncCurrent(learner("ada"));
  assert.equal(user.displayName, "Ada L");
  assert.equal(user.email, "ada@example.test");
});

test("grantOperator refuses an account that no longer has the email the index still lists", async () => {
  const { app, repo } = await setup();
  const listed = await app.users.syncCurrent(learner("ada", { email: "ada@example.test" }));
  await app.users.syncCurrent(learner("ada", { email: "new@example.test" }));
  repo.listUsersByEmail = async () => [listed];
  await assert.rejects(app.users.grantOperator({ email: "ada@example.test" }), /No account matches/);
  assert.equal((await repo.getUserByTokenIdentifier("cognito|ada")).role, undefined);
  assert.equal((await app.users.grantOperator({ subject: "ada" })).operator, true);
});
