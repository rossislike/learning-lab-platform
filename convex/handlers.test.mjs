// The Convex handlers themselves (queries, mutations, indexes), run in memory.
import assert from "node:assert/strict"
import process from "node:process"
import test, { after, before } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createBackend } from "../scripts/convex-test-backend.mjs"

const SECRET = "runner-secret-for-tests"
const HOUR = 3600_000
const learner = (name) => ({ subject: name, issuer: "https://clerk.test", tokenIdentifier: `clerk|${name}` })
const saved = {}

before(() => {
  for (const key of ["RUNNER_SHARED_SECRET", "ALLOW_UNAUTHENTICATED_LOCAL_MODE", "HOSTED_ENVIRONMENT", "MAX_ACTIVE_SESSIONS"]) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  process.env.RUNNER_SHARED_SECRET = SECRET
})
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function setup({ steps = [{ title: "One", content: "1", verify: "scripts/v.sh" }] } = {}) {
  const t = await createBackend()
  const labId = await t.run((ctx) =>
    ctx.db.insert("labs", {
      slug: "demo", title: "Demo", summary: "", status: "active", difficulty: 1, tags: [], manifestVersion: 2,
      area: "git", kind: "terminal", sourceDir: "git/demo", tabs: ["terminal"], steps, createdAt: 1, updatedAt: 1,
    }),
  )
  const addSession = (fields = {}) =>
    t.run((ctx) =>
      ctx.db.insert("sessions", {
        labId, learnerLabel: "x", sessionOwnerKey: "clerk|ada", status: "running", runner: "kubernetes", currentStep: 0,
        ttlSeconds: 3600, createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + HOUR, ...fields,
      }),
    )
  return { t, labId, addSession, get: (id) => t.run((ctx) => ctx.db.get(id)) }
}

test("the active-session limit counts sessions older than a long history", async () => {
  const { t, labId, addSession } = await setup()
  for (let i = 0; i < 5; i += 1) await addSession({ sessionOwnerKey: `clerk|old${i}` })
  for (let i = 0; i < 210; i += 1) await addSession({ sessionOwnerKey: "clerk|other", status: "stopped", cleanedAt: 1 })
  await assert.rejects(t.withIdentity(learner("new")).mutation("sessions:request", { labId, learnerLabel: "new" }), /Session limit reached \(5/)
})

test("one active session per learner; a new one is allowed once it ended", async () => {
  const { t, labId } = await setup()
  const ada = t.withIdentity(learner("ada"))
  const id = await ada.mutation("sessions:request", { labId, learnerLabel: "ada" })
  await assert.rejects(ada.mutation("sessions:request", { labId, learnerLabel: "ada" }), /already active/)
  await t.run((ctx) => ctx.db.patch(id, { status: "stopped" }))
  await ada.mutation("sessions:request", { labId, learnerLabel: "ada" })
})

test("listForDispatcher returns un-cleaned ended sessions, and never offers an expired one for launch", async () => {
  const { t, addSession } = await setup()
  for (let i = 0; i < 120; i += 1) await addSession({ status: "stopped", cleanedAt: 1 })
  const pending = await addSession({ status: "errored" })
  const fresh = await addSession({ status: "requested" })
  const late = await addSession({ status: "requested", expiresAt: Date.now() - 1000 })
  const work = await t.query("sessions:listForDispatcher", { runnerSecret: SECRET })
  assert.deepEqual(work.cleanup.map((session) => session._id), [pending])
  assert.deepEqual(work.startable.map(({ session }) => session._id), [fresh])
  assert.deepEqual(work.expired.map((session) => session._id), [late])
  assert.equal(work.active.length, 2)
})

test("agent tokens go only to the lease holder, and only while the session is starting", async () => {
  const { t, addSession } = await setup()
  const id = await addSession({ status: "requested" })
  const issue = (leaseHolder) => t.mutation("sessions:issueAgentToken", { runnerSecret: SECRET, sessionId: id, leaseHolder })
  await t.mutation("runners:acquireLease", { runnerSecret: SECRET, name: "dispatcher", holder: "leader", ttlMs: 60_000 })
  await assert.rejects(issue("leader"), /requested session/)
  await t.mutation("sessions:markStarting", { runnerSecret: SECRET, sessionId: id })
  await assert.rejects(issue("stalled"), /without the dispatcher lease/)
  assert.equal((await issue("leader")).token.length, 64)
  // Expired by a slow tick, but nobody has taken over.
  await t.run(async (ctx) => {
    for (const lease of await ctx.db.query("leases").collect()) await ctx.db.patch(lease._id, { expiresAt: 0 })
  })
  assert.equal((await issue("leader")).token.length, 64)
  await assert.rejects(issue("stalled"), /without the dispatcher lease/)
  await t.run((ctx) => ctx.db.patch(id, { status: "running" }))
  await assert.rejects(issue("leader"), /running session/)
})

test("the startup clock starts at the claim and later writes do not move it", async () => {
  const { t, addSession, get } = await setup()
  const id = await addSession({ status: "requested" })
  await t.mutation("sessions:markStarting", { runnerSecret: SECRET, sessionId: id })
  const { startingAt } = await get(id)
  assert.equal(typeof startingAt, "number")
  await delay(5)
  await t.mutation("sessions:updateRunnerMetadata", { runnerSecret: SECRET, sessionId: id, podName: "llp-x" })
  const session = await get(id)
  assert.equal(session.startingAt, startingAt)
  assert.ok(session.updatedAt > startingAt)
})

test("sweep: with no dispatcher, a stopping session frees the slot but still awaits pod cleanup", async () => {
  const { t, labId, addSession, get } = await setup()
  const longAgo = Date.now() - HOUR
  const id = await addSession({ status: "stopping", cleanupRequestedAt: longAgo, updatedAt: longAgo })
  await t.mutation("runners:heartbeat", { runnerSecret: SECRET, runner: "kubernetes", runnerId: "d", pollMs: 3000 })
  await t.mutation("sessions:sweep", {})
  assert.equal((await get(id)).status, "stopping", "a live dispatcher finishes its own cleanup")
  await t.run(async (ctx) => {
    for (const row of await ctx.db.query("runnerHeartbeats").collect()) await ctx.db.patch(row._id, { lastSeenAt: longAgo })
  })
  await t.mutation("sessions:sweep", {})
  assert.equal((await get(id)).status, "stopped")
  await t.withIdentity(learner("ada")).mutation("sessions:request", { labId, learnerLabel: "ada" })
  const work = await t.query("sessions:listForDispatcher", { runnerSecret: SECRET })
  assert.deepEqual(work.cleanup.map((session) => session._id), [id])
})

test("a learner moves the step pointer only while the workspace is up and unexpired", async () => {
  const { t, addSession } = await setup({ steps: [] })
  const ada = t.withIdentity(learner("ada"))
  for (const fields of [{ status: "starting" }, { status: "stopping" }, { status: "expired" }, { expiresAt: Date.now() - 1 }]) {
    const sessionId = await addSession(fields)
    await assert.rejects(ada.mutation("steps:setCurrentStep", { sessionId, step: 1 }), /not running/)
  }
  assert.equal(await ada.mutation("steps:setCurrentStep", { sessionId: await addSession(), step: 1 }), 1)
  const foreign = await addSession({ sessionOwnerKey: "clerk|bob" })
  await assert.rejects(ada.mutation("steps:setCurrentStep", { sessionId: foreign, step: 1 }), /Session not found/)
})

test("completedLabs keeps an old completion behind any history, per learner and in local mode", async () => {
  const { t, labId, addSession } = await setup()
  const [busyLabId, openLabId] = await t.run(async (ctx) => {
    const lab = { title: "Demo", summary: "", status: "active", difficulty: 1, tags: [], createdAt: 1, updatedAt: 1 }
    return [await ctx.db.insert("labs", { ...lab, slug: "busy" }), await ctx.db.insert("labs", { ...lab, slug: "open" })]
  })
  const sessionId = await addSession()
  const record = { labId, sessionId, learnerLabel: "x", status: "stopped", startedAt: 1, createdAt: 1, updatedAt: 1 }
  await t.run(async (ctx) => {
    await ctx.db.insert("progressRecords", { ...record, sessionOwnerKey: "clerk|ada", completedAt: 5 })
    await ctx.db.insert("progressRecords", { ...record, labId: openLabId, sessionOwnerKey: "clerk|ada" })
    for (let i = 0; i < 1000; i += 1) {
      await ctx.db.insert("progressRecords", { ...record, labId: busyLabId, sessionOwnerKey: "clerk|ada", completedAt: 6 + i })
    }
  })
  assert.deepEqual(await t.withIdentity(learner("ada")).query("progress:completedLabs", {}), [labId, busyLabId])
  assert.deepEqual(await t.withIdentity(learner("bob")).query("progress:completedLabs", {}), [])
  process.env.ALLOW_UNAUTHENTICATED_LOCAL_MODE = "true"
  try {
    assert.deepEqual(await t.query("progress:completedLabs", {}), [labId, busyLabId])
  } finally {
    delete process.env.ALLOW_UNAUTHENTICATED_LOCAL_MODE
  }
})

test("a passed step stays passed when a later run of its check fails", async () => {
  const { t, addSession } = await setup()
  const ada = t.withIdentity(learner("ada"))
  const sessionId = await addSession({ status: "starting" })
  const { token } = await t.mutation("sessions:issueAgentToken", { runnerSecret: SECRET, sessionId })
  await t.run((ctx) => ctx.db.patch(sessionId, { status: "running", currentStep: 1 }))
  const record = (passed, output) => t.mutation("steps:recordStepResult", { sessionToken: token, sessionId, stepIndex: 1, passed, output })
  const step = async () => (await ada.query("steps:listForSession", { sessionId })).results[0]
  await record(false, "not yet")
  assert.equal((await step()).status, "failed")
  await assert.rejects(ada.mutation("steps:setCurrentStep", { sessionId, step: 2 }), /not been verified/)
  await record(true, "")
  await record(false, "undone by step 2")
  const { status, output, attempts } = await step()
  assert.deepEqual({ status, output, attempts }, { status: "passed", output: "", attempts: 3 })
  assert.equal(await ada.mutation("steps:setCurrentStep", { sessionId, step: 2 }), 2)
})

test("a check still running at Stop or at the TTL records its result; one after cleanup does not", async () => {
  for (const fields of [{ status: "stopping" }, { expiresAt: Date.now() - 1000 }]) {
    const { t, addSession } = await setup()
    const sessionId = await addSession({ status: "starting" })
    const { token } = await t.mutation("sessions:issueAgentToken", { runnerSecret: SECRET, sessionId })
    await t.run((ctx) => ctx.db.patch(sessionId, { status: "running", currentStep: 1, ...fields }))
    const report = () => t.mutation("steps:recordStepResult", { sessionToken: token, sessionId, stepIndex: 1, passed: true })
    assert.equal((await report()).completedSteps, 1)
    if (fields.status === "stopping") await t.mutation("sessions:markCleaned", { runnerSecret: SECRET, sessionId, summary: "" })
    else await t.mutation("sessions:markExpired", { runnerSecret: SECRET, sessionId })
    await assert.rejects(report(), /authorization failed/)
  }
})

test("a signed-in learner is labelled by their identity, not by the browser", async () => {
  const labelFor = async (identity) => {
    const { t, labId, get } = await setup()
    return (await get(await t.withIdentity(identity).mutation("sessions:request", { labId, learnerLabel: "learner" }))).learnerLabel
  }
  assert.equal(await labelFor({ ...learner("ada"), name: "Ada L", email: "ada@example.test" }), "Ada L")
  assert.equal(await labelFor({ ...learner("ada"), email: "ada@example.test" }), "ada@example.test")
  assert.equal(await labelFor(learner("user_0123456789")), "Learner 23456789")
})
