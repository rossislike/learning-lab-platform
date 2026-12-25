// Two dispatchers overlapping on one session (a rollout, a stalled leader),
// against the real Convex handlers and an in-memory Kubernetes.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import process from "node:process"
import test, { after, before } from "node:test"
import { createBackend } from "../../scripts/convex-test-backend.mjs"
import { createDispatcher } from "./dispatcher.mjs"
import { agentTokenOf } from "./pod-spec.mjs"

const SECRET = "runner-secret-for-tests"
const quiet = { info() {}, warn() {}, error() {} }
const previousSecret = process.env.RUNNER_SHARED_SECRET
before(() => (process.env.RUNNER_SHARED_SECRET = SECRET))
after(() => {
  if (previousSecret === undefined) delete process.env.RUNNER_SHARED_SECRET
  else process.env.RUNNER_SHARED_SECRET = previousSecret
})

/** A promise to wait on and the function that settles it. */
function gate() {
  let open
  const opened = new Promise((resolve) => (open = resolve))
  return { opened, open }
}

function sharedCluster() {
  const pods = new Map()
  let uids = 0
  return {
    pods,
    getPod: async (name) => pods.get(name) ?? null,
    listPods: async () => [...pods.values()],
    async createPod(manifest) {
      const { name } = manifest.metadata
      if (pods.has(name)) throw Object.assign(new Error("exists"), { status: 409 })
      const pod = structuredClone(manifest)
      Object.assign(pod.metadata, { uid: `uid-${++uids}`, creationTimestamp: new Date().toISOString() })
      pod.status = { phase: "Pending" }
      pods.set(name, pod)
    },
    async deletePod(name, { uid } = {}) {
      if (!pods.has(name) || (uid && pods.get(name).metadata.uid !== uid)) return false
      return pods.delete(name)
    },
  }
}

async function setup() {
  const t = await createBackend()
  const cluster = sharedCluster()
  const sessionId = await t.run(async (ctx) => {
    const labId = await ctx.db.insert("labs", {
      slug: "demo", title: "Demo", summary: "", status: "active", difficulty: 1, tags: [], manifestVersion: 2, area: "git",
      kind: "terminal", sourceDir: "git/demo", tabs: ["terminal"], workspace: { cwd: "/workspace", user: "learner" }, createdAt: 1, updatedAt: 1,
    })
    const timestamp = Date.now()
    return await ctx.db.insert("sessions", {
      labId, learnerLabel: "x", status: "requested", runner: "kubernetes", ttlSeconds: 3600,
      createdAt: timestamp, updatedAt: timestamp, expiresAt: timestamp + 3600_000,
    })
  })
  const withSecret = (args) => ({ runnerSecret: SECRET, ...args })
  const convex = { query: (path, args) => t.query(path, withSecret(args)), mutation: (path, args) => t.mutation(path, withSecret(args)) }

  /** With `stalled`, its first create waits for `stalled.resume` after it opened `stalled.reached`. */
  const dispatcher = (runnerId, stalled) => {
    let first = true
    const createPod = async (manifest) => {
      if (stalled && first) {
        first = false
        stalled.reached.open()
        await stalled.resume.opened
      }
      return await cluster.createPod(manifest)
    }
    const config = {
      namespace: "sessions", image: "i", convexUrl: "https://example.convex.cloud", hostSuffix: "lab.localhost",
      bundle: { mode: "hostPath", hostRoot: "/scenarios" }, runnerId,
    }
    return createDispatcher({ convex, k8s: { ...cluster, createPod }, config, logger: quiet })
  }
  return {
    cluster,
    dispatcher,
    session: () => t.run((ctx) => ctx.db.get(sessionId)),
    pod: () => [...cluster.pods.values()][0],
    podReady() {
      this.pod().status = { phase: "Running", podIP: "10.0.0.5", conditions: [{ type: "Ready", status: "True" }] }
    },
    expireLease: () =>
      t.run(async (ctx) => {
        for (const lease of await ctx.db.query("leases").collect()) await ctx.db.patch(lease._id, { expiresAt: 0 })
      }),
  }
}

const stall = () => ({ reached: gate(), resume: gate() })
const holdsCurrentToken = (pod, session) => createHash("sha256").update(agentTokenOf(pod)).digest("hex") === session.agentTokenHash

for (const { when, running, regained } of [
  { when: "still starts", running: false, regained: false },
  { when: "already runs", running: true, regained: false },
  { when: "still starts and the stalled dispatcher leads again", running: false, regained: true },
]) {
  test(`a dispatcher that stalled before its create leaves its successor's pod alone (session ${when})`, async () => {
    const env = await setup()
    const stalled = stall()
    const a = env.dispatcher("a", stalled)
    const b = env.dispatcher("b")
    const tickOfA = a.tick()
    await stalled.reached.opened
    await env.expireLease()
    await b.tick()
    const { uid } = env.pod().metadata
    if (running) {
      env.podReady()
      await b.tick()
      assert.equal((await env.session()).status, "running")
    }
    if (regained) {
      await env.expireLease()
      await env.dispatcher("a").tick()
    }
    stalled.resume.open()
    await tickOfA
    assert.equal(env.pod()?.metadata.uid, uid)
    assert.ok(holdsCurrentToken(env.pod(), await env.session()))
    env.podReady()
    await env.expireLease()
    await a.tick()
    await a.tick()
    assert.equal((await env.session()).status, "running")
  })
}

test("a pod created late with a replaced token is itself replaced, and its successor runs", async () => {
  const env = await setup()
  const [stalledA, stalledB] = [stall(), stall()]
  const a = env.dispatcher("a", stalledA)
  const b = env.dispatcher("b", stalledB)
  const tickOfB = b.tick()
  await stalledB.reached.opened
  await env.expireLease()
  const tickOfA = a.tick() // issues the token that stays current
  await stalledA.reached.opened
  stalledB.resume.open()
  await tickOfB
  const outdated = env.pod()
  assert.ok(!holdsCurrentToken(outdated, await env.session()))
  stalledA.resume.open()
  await tickOfA
  assert.equal(env.pod(), undefined)
  await a.tick()
  assert.ok(holdsCurrentToken(env.pod(), await env.session()))
  env.podReady()
  await a.tick()
  assert.equal((await env.session()).status, "running")
})

test("a ready pod with an outdated token is replaced, never published", async () => {
  const env = await setup()
  const stalled = stall()
  const b = env.dispatcher("b", stalled)
  const tickOfB = b.tick()
  await stalled.reached.opened
  await env.expireLease()
  // A issues a newer token, then its create fails outright.
  const createPod = env.cluster.createPod
  env.cluster.createPod = async () => {
    throw new Error("connection reset")
  }
  const a = env.dispatcher("a")
  await a.tick()
  env.cluster.createPod = createPod
  stalled.resume.open()
  await tickOfB
  env.podReady()
  await a.tick()
  assert.equal(env.pod(), undefined)
  assert.equal((await env.session()).status, "starting")
  await a.tick()
  assert.ok(holdsCurrentToken(env.pod(), await env.session()))
})
