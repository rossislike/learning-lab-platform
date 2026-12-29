// Two dispatchers overlapping on one session (a rollout, a stalled leader),
// against the hexagonal control-plane handlers and an in-memory Kubernetes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createControlPlane } from "../../control-plane/application/index.ts";
import { InMemoryControlPlaneRepository } from "../../control-plane/adapters/dynamodb/inMemoryRepository.ts";
import { createHttpRouter } from "../../control-plane/adapters/http/router.ts";
import { generateSortableId } from "../../control-plane/domain/ids.ts";
import { createDispatcher } from "./dispatcher.mjs";
import { agentTokenOf } from "./pod-spec.mjs";

const SECRET = "runner-secret-for-tests";
const quiet = { info() {}, warn() {}, error() {} };

function gate() {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  return { opened, open };
}

function sharedCluster() {
  const pods = new Map();
  let uids = 0;
  return {
    pods,
    getPod: async (name) => pods.get(name) ?? null,
    listPods: async () => [...pods.values()],
    async createPod(manifest) {
      const { name } = manifest.metadata;
      if (pods.has(name)) throw Object.assign(new Error("exists"), { status: 409 });
      const pod = structuredClone(manifest);
      Object.assign(pod.metadata, { uid: `uid-${++uids}`, creationTimestamp: new Date().toISOString() });
      pod.status = { phase: "Pending" };
      pods.set(name, pod);
    },
    async deletePod(name, { uid } = {}) {
      if (!pods.has(name) || (uid && pods.get(name).metadata.uid !== uid)) return false;
      return pods.delete(name);
    },
  };
}

async function setup() {
  const repo = new InMemoryControlPlaneRepository();
  const app = createControlPlane({
    repo,
    config: {
      allowUnauthenticatedLocalMode: true,
      hostedEnvironment: "local",
      runnerSharedSecret: SECRET,
      maxActiveSessions: 5,
    },
  });
  const router = createHttpRouter({ app, allowUnauthenticatedLocalMode: true });
  const cluster = sharedCluster();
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
    workspace: { cwd: "/workspace", user: "learner" },
    updatedAt: 1,
    newLabId: generateSortableId(1),
    timestamp: 1,
  });
  const sessionId = await app.sessions.request({ identity: null }, { labId: lab._id, learnerLabel: "x" });

  async function callRpc(kind, path, args = {}) {
    const resp = await router({
      method: "POST",
      path: `/api/${kind}`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, args: { runnerSecret: SECRET, ...args }, format: "json" }),
    });
    const body = JSON.parse(resp.body);
    if (resp.statusCode >= 200 && resp.statusCode < 300 && body.status === "success") return body.value;
    throw new Error(body.errorMessage ?? `HTTP ${resp.statusCode}`);
  }
  const convex = {
    query: (path, args) => callRpc("query", path, args),
    mutation: (path, args) => callRpc("mutation", path, args),
  };

  const dispatcher = (runnerId, stalled) => {
    let first = true;
    const createPod = async (manifest) => {
      if (stalled && first) {
        first = false;
        stalled.reached.open();
        await stalled.resume.opened;
      }
      return await cluster.createPod(manifest);
    };
    const config = {
      namespace: "sessions",
      image: "i",
      convexUrl: "https://api.example.test",
      hostSuffix: "lab.localhost",
      bundle: { mode: "hostPath", hostRoot: "/scenarios" },
      runnerId,
    };
    return createDispatcher({ convex, k8s: { ...cluster, createPod }, config, logger: quiet });
  };
  return {
    cluster,
    dispatcher,
    session: () => repo.getSession(sessionId),
    pod: () => [...cluster.pods.values()][0],
    podReady() {
      this.pod().status = { phase: "Running", podIP: "10.0.0.5", conditions: [{ type: "Ready", status: "True" }] };
    },
    expireLease: async () => {
      for (const lease of repo.leases.values()) lease.expiresAt = 0;
    },
  };
}

const stall = () => ({ reached: gate(), resume: gate() });
const holdsCurrentToken = (pod, session) =>
  createHash("sha256").update(agentTokenOf(pod)).digest("hex") === session.agentTokenHash;

for (const { when, running, regained } of [
  { when: "still starts", running: false, regained: false },
  { when: "already runs", running: true, regained: false },
  { when: "still starts and the stalled dispatcher leads again", running: false, regained: true },
]) {
  test(`a dispatcher that stalled before its create leaves its successor's pod alone (session ${when})`, async () => {
    const env = await setup();
    const stalled = stall();
    const a = env.dispatcher("a", stalled);
    const b = env.dispatcher("b");
    const tickOfA = a.tick();
    await stalled.reached.opened;
    await env.expireLease();
    await b.tick();
    const { uid } = env.pod().metadata;
    if (running) {
      env.podReady();
      await b.tick();
      assert.equal((await env.session()).status, "running");
    }
    if (regained) {
      await env.expireLease();
      await env.dispatcher("a").tick();
    }
    stalled.resume.open();
    await tickOfA;
    assert.equal(env.pod()?.metadata.uid, uid);
    assert.ok(holdsCurrentToken(env.pod(), await env.session()));
    env.podReady();
    await env.expireLease();
    await a.tick();
    await a.tick();
    assert.equal((await env.session()).status, "running");
  });
}

test("a pod created late with a replaced token is itself replaced, and its successor runs", async () => {
  const env = await setup();
  const [stalledA, stalledB] = [stall(), stall()];
  const a = env.dispatcher("a", stalledA);
  const b = env.dispatcher("b", stalledB);
  const tickOfB = b.tick();
  await stalledB.reached.opened;
  await env.expireLease();
  const tickOfA = a.tick();
  await stalledA.reached.opened;
  stalledB.resume.open();
  await tickOfB;
  const outdated = env.pod();
  assert.ok(!holdsCurrentToken(outdated, await env.session()));
  stalledA.resume.open();
  await tickOfA;
  assert.equal(env.pod(), undefined);
  await a.tick();
  assert.ok(holdsCurrentToken(env.pod(), await env.session()));
  env.podReady();
  await a.tick();
  assert.equal((await env.session()).status, "running");
});

test("a ready pod with an outdated token is replaced, never published", async () => {
  const env = await setup();
  const stalled = stall();
  const b = env.dispatcher("b", stalled);
  const tickOfB = b.tick();
  await stalled.reached.opened;
  await env.expireLease();
  const createPod = env.cluster.createPod;
  env.cluster.createPod = async () => {
    throw new Error("connection reset");
  };
  const a = env.dispatcher("a");
  await a.tick();
  env.cluster.createPod = createPod;
  stalled.resume.open();
  await tickOfB;
  env.podReady();
  await a.tick();
  assert.equal(env.pod(), undefined);
  assert.equal((await env.session()).status, "starting");
  await a.tick();
  assert.ok(holdsCurrentToken(env.pod(), await env.session()));
});
