// A small stand-in for systemd, so that this exercise runs in a session pod.
//
// Real systemd needs a privileged container, which a learner must never get
// (docs/decisions/0005-kubernetes-execution-model.md). This answers `systemctl`, `journalctl` and
// `systemd-analyze verify` for simple services in systemd 257's own words and
// exit codes; scripts/lab-systemd.test.mjs compares it with a recorded session.
//
//   node main.mjs systemctl start myapp
//
// The first command starts a daemon that plays PID 1. It keeps units in memory,
// which is what makes `daemon-reload` matter, and it runs the services. The
// commands are clients that talk to it over a socket.
//
// Known difference: services run as root, because a session pod cannot switch
// users. User= must exist and be able to reach the program, but no more.

import { spawn } from "node:child_process";
import { mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { journalctl, systemctl, systemdAnalyze } from "./commands.mjs";
import { Manager } from "./manager.mjs";
import { ROOT, RUN_DIR } from "./unit-file.mjs";

const TOOLS = { systemctl, journalctl, "systemd-analyze": systemdAnalyze };
const SOCKET = `${RUN_DIR}/bus`;
const DAEMON_START_MS = 10_000;

// --- Daemon. One JSON request per connection; the reply is a line of JSON per
// piece of output, then { exit }.

function serve(manager, socket) {
  const closed = new Promise((resolve) => socket.once("close", resolve));
  const send = (frame) => socket.writable && socket.write(`${JSON.stringify(frame)}\n`);
  const lines = createInterface({ input: socket });
  // A client may leave before it has read everything (`| head`); `closed`
  // handles that. readline repeats the socket's error, so both need a listener.
  for (const source of [socket, lines]) source.on("error", () => {});
  lines.once("line", async (line) => {
    let exit = 1;
    try {
      const { tool, argv, cwd, tty } = JSON.parse(line);
      exit = await TOOLS[tool](manager, argv, { cwd, tty, closed, out: (text) => send({ out: text }), err: (text) => send({ err: text }) });
    } catch (error) {
      send({ err: `[lab] The simulated systemd failed: ${error.stack}` });
    }
    send({ exit });
    socket.end();
  });
}

async function runDaemon() {
  mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  // Two first commands can each start a daemon; the later one leaves.
  if (await connectOnce().then((socket) => socket.destroy(), () => null)) return;
  try {
    unlinkSync(SOCKET);
  } catch {
    // There was none.
  }
  const manager = new Manager();
  createServer((socket) => serve(manager, socket)).listen(SOCKET);
}

// --- Client

function connectOnce() {
  return new Promise((resolve, reject) => {
    const socket = connect(SOCKET, () => resolve(socket));
    socket.once("error", reject);
  });
}

async function connectToDaemon() {
  try {
    return await connectOnce();
  } catch {
    // The tests start their own daemon, and stop it.
    if (!ROOT) spawn(process.execPath, [fileURLToPath(import.meta.url), "daemon"], { cwd: "/", detached: true, stdio: "ignore" }).unref();
  }
  for (const deadline = Date.now() + DAEMON_START_MS; ; ) {
    try {
      return await connectOnce();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

async function runClient(tool, argv) {
  const socket = await connectToDaemon();
  socket.write(`${JSON.stringify({ tool, argv, cwd: process.cwd(), tty: Boolean(process.stdout.isTTY) })}\n`);
  process.stdout.on("error", () => process.exit(0)); // `| head` closed the pipe.
  for await (const line of createInterface({ input: socket })) {
    const { out, err, exit } = JSON.parse(line);
    if (out !== undefined) process.stdout.write(`${out}\n`);
    if (err !== undefined) process.stderr.write(`${err}\n`);
    if (exit !== undefined) return exit;
  }
  process.stderr.write("[lab] The simulated systemd stopped. Run the command again to restart it.\n");
  return 1;
}

const [mode, ...argv] = process.argv.slice(2);
if (mode === "daemon") await runDaemon();
else if (Object.hasOwn(TOOLS, mode)) process.exitCode = await runClient(mode, argv);
else {
  process.stderr.write(`usage: main.mjs ${Object.keys(TOOLS).join("|")} [ARGUMENT...]\n`);
  process.exitCode = 2;
}
