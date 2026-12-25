import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { ManagedProcess } from "./processes.mjs"

/** Runs a process that exits after `aliveMs`, counting its starts for `forMs`. */
async function startsWithin(forMs, { aliveMs, stableMs }) {
  let starts = 0
  const managed = new ManagedProcess({
    name: "crasher",
    command: "sleep",
    args: [String(aliveMs / 1000)],
    env: process.env,
    logger: { info: () => (starts += 1) },
    stableMs,
    restartDelayMs: 1,
  })
  managed.start()
  await delay(forMs)
  const { status } = managed
  managed.stop()
  return { starts, status }
}

test("a process that keeps crashing at once is given up on after three restarts", async () => {
  assert.deepEqual(await startsWithin(600, { aliveMs: 1, stableMs: 60_000 }), { starts: 4, status: "failed" })
})

test("crashes after a healthy run do not add up", async () => {
  const { starts, status } = await startsWithin(900, { aliveMs: 50, stableMs: 40 })
  assert.ok(starts > 4, `${starts} starts`)
  assert.notEqual(status, "failed")
})
