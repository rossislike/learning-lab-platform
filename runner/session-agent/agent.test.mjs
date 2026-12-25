// The agent's entry point as its own process, the way the pod runs it.

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address()
  server.close()
  return port
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function openTerminal(url) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const ws = new WebSocket(url)
    ws.binaryType = "arraybuffer"
    if (await new Promise((done) => ((ws.onopen = () => done(true)), (ws.onerror = () => done(false))))) return ws
    await delay(50)
  }
  assert.fail("the agent did not come up")
}

test("SIGTERM ends a shell that ignores the hangup before the agent exits, in bounded time", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(resolve(tmpdir(), "llp-agent-entry-"))
  await mkdir(resolve(root, "home"))
  await writeFile(
    resolve(root, "manifest.json"),
    JSON.stringify({ schemaVersion: 2, slug: "demo", kind: "terminal", workspace: { cwd: resolve(root, "workspace"), user: "learner" }, steps: [] }),
  )
  const port = await freePort()
  const agent = spawn(process.execPath, [new URL("agent.mjs", import.meta.url).pathname], {
    env: { PATH: process.env.PATH, HOME: resolve(root, "home"), LAB_SCENARIO_DIR: root, AGENT_PORT: String(port), AGENT_ALLOWED_WORKSPACE_ROOTS: tmpdir() },
    stdio: ["ignore", "ignore", "inherit"],
  })
  let shell
  try {
    const ws = await openTerminal(`ws://127.0.0.1:${port}/pty?id=1`)
    let output = ""
    ws.onmessage = ({ data }) => (output += typeof data === "string" ? data : Buffer.from(data).toString("utf8"))
    ws.send("trap '' HUP; echo shell=$$=\n")
    while (!shell) {
      await delay(20)
      shell = Number(output.match(/shell=(\d+)=/)?.[1])
    }
    assert.ok(isAlive(shell))
    const exited = once(agent, "exit")
    const signalledAt = Date.now()
    agent.kill("SIGTERM")
    agent.kill("SIGTERM") // a repeated signal must not cut the escalation short
    const [code] = await exited
    assert.equal(code, 0)
    assert.ok(Date.now() - signalledAt < 5000)
    assert.equal(isAlive(shell), false)
  } finally {
    agent.kill("SIGKILL")
    if (shell && isAlive(shell)) process.kill(shell, "SIGKILL")
    await rm(root, { recursive: true, force: true })
  }
})
