import assert from "node:assert/strict";
import test from "node:test";
import {
  AccessGrantEntity,
  ApprovalEntity,
  AreaEntity,
  BootstrapCodeEntity,
  ExerciseTimeEntity,
  LabCompletionEntity,
  LabEntity,
  LabSlugEntity,
  ProgressEntity,
  RouteEntity,
  RunnerHeartbeatEntity,
  SessionEntity,
  SessionEventEntity,
  SessionStepEntity,
  UserEntity,
} from "./index.ts";

test("UserEntity round-trips and uses sparse GSI2 only when email is set", () => {
  const withEmail = {
    _id: "0000000001userabcdefghijkl",
    subject: "sub-123",
    tokenIdentifier: "https://cognito-idp.us-east-2.amazonaws.com/pool|sub-123",
    displayName: "Ada Lovelace",
    email: "Ada@Example.com",
    imageUrl: "https://example.com/ada.png",
    role: "operator",
    createdAt: 100,
    updatedAt: 200,
    lastSeenAt: 300,
  };
  const item = UserEntity.toItem(withEmail);
  assert.equal(item.Type.S, "User");
  assert.equal(item.GSI1PK.S, "USER_SUB#sub-123");
  assert.equal(item.GSI2PK.S, "USER_EMAIL#ada@example.com");
  assert.deepEqual(UserEntity.fromItem(item), withEmail);

  const withoutEmail = { ...withEmail };
  delete withoutEmail.email;
  const item2 = UserEntity.toItem(withoutEmail);
  assert.equal(item2.GSI2PK, undefined);
  assert.deepEqual(UserEntity.fromItem(item2), withoutEmail);
});

test("AreaEntity, LabEntity, and LabSlugEntity round-trip with sparse area GSI2", () => {
  const area = {
    _id: "git",
    slug: "git",
    title: "Git",
    summary: "Version control",
    displayOrder: 2,
    createdAt: 10,
    updatedAt: 20,
  };
  const areaItem = AreaEntity.toItem(area);
  assert.equal(areaItem.GSI1PK.S, "CATALOG#AREAS");
  assert.equal(areaItem.GSI1SK.S, "AREA#00002#git");
  assert.deepEqual(AreaEntity.fromItem(areaItem), area);

  const lab = {
    _id: "0000000001lababcdefghijklm",
    slug: "first-commit",
    title: "First Commit",
    summary: "Make a commit",
    status: "active",
    difficulty: 1,
    tags: ["git", "basics"],
    displayOrder: 1,
    manifestVersion: 2,
    area: "git",
    kind: "terminal",
    tabs: ["terminal"],
    workspace: { cwd: "/workspace", user: "learner" },
    steps: [{ title: "Init", content: "Run git init", verify: "scripts/v.sh" }],
    sourceDir: "git/first-commit",
    createdAt: 10,
    updatedAt: 20,
  };
  const activeItem = LabEntity.toItem(lab);
  assert.equal(activeItem.GSI1SK.S, `ACTIVE#${lab._id}`);
  assert.equal(activeItem.GSI2PK.S, "LAB_AREA#git");
  assert.deepEqual(LabEntity.fromItem(activeItem), lab);

  const archived = { ...lab, status: "archived" };
  const archivedItem = LabEntity.toItem(archived);
  assert.equal(archivedItem.GSI2PK, undefined, "archived labs drop out of active area GSI2");
  assert.deepEqual(LabEntity.fromItem(archivedItem), archived);

  const slugItem = LabSlugEntity.toItem("first-commit", lab._id);
  assert.deepEqual(LabSlugEntity.fromItem(slugItem), { slug: "first-commit", labId: lab._id });
});

test("SessionEntity places active, uncleaned terminal, and cleaned sessions into sparse GSI2 correctly", () => {
  const base = {
    _id: "0000000001sesabcdefghijklm",
    labId: "0000000001lababcdefghijklm",
    learnerLabel: "Ada",
    ownerSubject: "sub-1",
    sessionOwnerKey: "iss|sub-1",
    status: "running",
    runner: "kubernetes",
    routeId: "a".repeat(24),
    podIp: "10.0.0.5",
    currentStep: 1,
    ttlSeconds: 3600,
    createdAt: 1000,
    updatedAt: 2000,
    expiresAt: 5000,
  };

  const activeItem = SessionEntity.toItem(base);
  assert.equal(activeItem.GSI2PK.S, "SESSION_WORK#ACTIVE");
  assert.equal(activeItem.GSI2SK.S, `SESSION#${base._id}`);
  assert.equal(activeItem.GSI3PK.S, "SESSIONS#ALL");
  assert.deepEqual(SessionEntity.fromItem(activeItem), base);

  const uncleanedTerminal = { ...base, status: "stopped", stoppedAt: 3000, updatedAt: 3000 };
  const uncleanedItem = SessionEntity.toItem(uncleanedTerminal);
  assert.equal(uncleanedItem.GSI2PK.S, "SESSION_WORK#CLEANUP");
  assert.equal(uncleanedItem.GSI2SK.S, `0000000003000#${base._id}`);

  const cleanedTerminal = {
    ...uncleanedTerminal,
    exerciseStartedAt: 2100,
    completedAt: 2900,
    cleanedAt: 4000,
    updatedAt: 4000,
  };
  const cleanedItem = SessionEntity.toItem(cleanedTerminal);
  assert.equal(cleanedItem.GSI2PK, undefined, "cleaned terminal sessions drop out of GSI2");
  assert.deepEqual(SessionEntity.fromItem(cleanedItem), cleanedTerminal);
});

test("Approval, Route, Step, Event, Progress, Completion, Bootstrap, Grant, Heartbeat round-trip", () => {
  const approval = {
    _id: "0000000001appabcdefghijklm",
    labId: "lab1",
    slug: "demo",
    environment: "dev",
    artifactSha256: "a".repeat(64),
    artifactKey: `scenarios/demo/bundles/sha256/${"a".repeat(64)}.tar`,
    artifactSizeBytes: 1234,
    manifestSha256: "b".repeat(64),
    manifestKey: `scenarios/demo/manifests/sha256/${"b".repeat(64)}.json`,
    sourceManifestSha256: "c".repeat(64),
    runtime: { kind: "terminal", ttlSeconds: 3600, workspace: { cwd: "/w", user: "learner" }, tabs: ["terminal"], stepCount: 1 },
    schemaVersion: 2,
    status: "active",
    approvedAt: 100,
  };
  assert.deepEqual(ApprovalEntity.fromItem(ApprovalEntity.toItem(approval)), approval);
  assert.equal(ApprovalEntity.toItem({ ...approval, status: "superseded" }).GSI1PK, undefined);

  const route = {
    routeId: "r".repeat(24),
    sessionId: "s1",
    status: "running",
    podIp: "10.0.0.2",
    agentPort: 7000,
    expiresAt: 9999,
    updatedAt: 1000,
  };
  assert.deepEqual(RouteEntity.fromItem(RouteEntity.toItem(route)), route);

  const step = {
    sessionId: "s1",
    stepIndex: 2,
    status: "passed",
    output: "ok",
    attempts: 1,
    verifiedAt: 500,
    lastIdempotencyKey: "k1",
    createdAt: 400,
    updatedAt: 500,
  };
  const stepItem = SessionStepEntity.toItem(step);
  assert.equal(stepItem.SK.S, "STEP#0002");
  assert.deepEqual(SessionStepEntity.fromItem(stepItem), step);

  const event = { _id: "ev1", sessionId: "s1", level: "info", message: "started", metadata: { ok: true }, createdAt: 10 };
  const eventItem = SessionEventEntity.toItem(event);
  assert.equal(eventItem.SK.S, "#EVENT#ev1");
  assert.deepEqual(SessionEventEntity.fromItem(eventItem), event);

  const progress = {
    sessionId: "s1",
    labId: "lab1",
    learnerLabel: "Ada",
    sessionOwnerKey: "iss|sub",
    status: "running",
    completedSteps: 1,
    totalSteps: 2,
    startedAt: 10,
    exerciseStartedAt: 15,
    createdAt: 10,
    updatedAt: 20,
  };
  assert.deepEqual(ProgressEntity.fromItem(ProgressEntity.toItem(progress)), progress);

  const compItem = LabCompletionEntity.toItem("iss|sub", "lab1", 999);
  assert.deepEqual(LabCompletionEntity.fromItem(compItem), { ownerKey: "iss|sub", labId: "lab1", completedAt: 999 });

  const time = { ownerKey: "iss|sub", labId: "lab1", sessionId: "s1", durationMs: 984, completedAt: 999 };
  const timeItem = ExerciseTimeEntity.toItem(time);
  assert.deepEqual(ExerciseTimeEntity.fromItem(timeItem), time);
  assert.deepEqual([timeItem.PK, timeItem.SK.S], [compItem.PK, "TIME#lab1#s1"], "beside the completion, one per session");
  assert.notEqual(timeItem.GSI1PK.S, compItem.GSI1PK.S, "local completedLabs reads its whole index partition");

  const code = {
    _id: "c1",
    sessionId: "s1",
    routeId: "r".repeat(24),
    scope: "workspace",
    ownerKey: "iss|sub",
    codeHash: "f".repeat(64),
    createdAt: 1000,
    expiresAt: 61000,
  };
  const codeItem = BootstrapCodeEntity.toItem(code);
  assert.equal(Number(codeItem.TTL.N), 61 + 3600);
  assert.deepEqual(BootstrapCodeEntity.fromItem(codeItem), code);

  const grant = {
    _id: "g1",
    sessionId: "s1",
    routeId: "r".repeat(24),
    scope: "workspace",
    role: "owner",
    ownerKey: "iss|sub",
    verifierHash: "e".repeat(64),
    status: "active",
    issuedAt: 1000,
    expiresAt: 3601000,
  };
  const grantItem = AccessGrantEntity.toItem(grant);
  assert.equal(grantItem.GSI1PK.S, "SESSION_GRANTS#s1");
  assert.deepEqual(AccessGrantEntity.fromItem(grantItem), grant);
  assert.equal(AccessGrantEntity.toItem({ ...grant, status: "revoked" }).GSI1PK, undefined);

  const hb = {
    runner: "kubernetes",
    runnerId: "disp-1",
    pollMs: 3000,
    pid: 42,
    hostname: "host-1",
    lastSeenAt: 500,
    createdAt: 100,
    updatedAt: 500,
  };
  assert.deepEqual(RunnerHeartbeatEntity.fromItem(RunnerHeartbeatEntity.toItem(hb)), hb);
});
