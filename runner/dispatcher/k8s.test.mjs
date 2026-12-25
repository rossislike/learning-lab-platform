import assert from "node:assert/strict"
import { createServer } from "node:http"
import test from "node:test"
import { createKubernetesClient } from "./k8s.mjs"

async function withApiServer(handler, check) {
  const server = createServer(handler)
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  try {
    const config = { server: `http://127.0.0.1:${server.address().port}`, token: "t" }
    await check(await createKubernetesClient({ namespace: "sessions", config, timeoutMs: 1000 }))
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}

const truncate = (res) => {
  res.writeHead(200, { "content-type": "application/json", "content-length": "100" })
  res.write('{"items": [', () => res.destroy())
}

test("a response cut off mid-body is retried once on reads", async () => {
  let calls = 0
  await withApiServer(
    (_req, res) => ((calls += 1) === 1 ? truncate(res) : res.end('{"items":[{"metadata":{"name":"p"}}]}')),
    async (k8s) => assert.equal((await k8s.listPods()).length, 1),
  )
  assert.equal(calls, 2)
})

test("a response that keeps being cut off rejects instead of hanging the tick", { timeout: 5000 }, async () => {
  await withApiServer(
    (_req, res) => truncate(res),
    async (k8s) => {
      await assert.rejects(k8s.listPods())
      await assert.rejects(k8s.deletePod("p"))
    },
  )
})

test("a successful answer that is not a pod list rejects: it does not mean there are no pods", async () => {
  for (const body of ['{"items": [', "", "{}", '{"kind":"PodList","items":{}}']) {
    await withApiServer(
      (_req, res) => res.end(body),
      async (k8s) => await assert.rejects(k8s.listPods(), /not (JSON|a pod list)/, body),
    )
  }
})

test("a garbled answer to a read is retried once", async () => {
  let calls = 0
  await withApiServer(
    (_req, res) => res.end((calls += 1) === 1 ? '{"items": [' : '{"items":[]}'),
    async (k8s) => assert.deepEqual(await k8s.listPods(), []),
  )
  assert.equal(calls, 2)
})

test("deletePod with a uid is conditional on it, and a pod that took the name counts as not deleted", async () => {
  const bodies = []
  let status = 200
  await withApiServer(
    async (req, res) => {
      let text = ""
      for await (const chunk of req) text += chunk
      bodies.push(JSON.parse(text))
      res.writeHead(status, { "content-type": "application/json" }).end('{"kind":"Status"}')
    },
    async (k8s) => {
      assert.equal(await k8s.deletePod("p", { uid: "u1" }), true)
      status = 409
      assert.equal(await k8s.deletePod("p", { uid: "u1" }), false)
      await assert.rejects(k8s.deletePod("p"), /409/)
    },
  )
  assert.deepEqual(bodies[0], { gracePeriodSeconds: 10, preconditions: { uid: "u1" } })
  assert.deepEqual(bodies[2], { gracePeriodSeconds: 10 })
})
