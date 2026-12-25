import assert from "node:assert/strict"
import test from "node:test"
import { TerminalManager, loadPtyBackend } from "./pty.mjs"

test("killAll ends a shell that ignores the hangup", async () => {
  const backend = await loadPtyBackend({ logger: {} })
  const manager = new TerminalManager({ backend, args: ["-c", "trap '' HUP; echo ignoring; while :; do sleep 0.1; done"], env: process.env })
  const terminal = manager.getOrCreate("1")
  await new Promise((resolve) => terminal.onData(() => terminal.scrollback.includes("ignoring") && resolve()))
  const exited = new Promise((resolve) => terminal.onExit(resolve))
  manager.killAll()
  await exited
  assert.equal(terminal.exited, true)
})
