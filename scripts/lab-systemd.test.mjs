// Compares the BF-05 scenario's simulated systemd with a recording of the real
// one: fixtures/lab-systemd/session.sh is replayed and must print session.txt,
// apart from times, process IDs and resource usage.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { projectRoot } from "./scenario-catalog.mjs";

const SIMULATOR = join(projectRoot, "scenarios/the-way-of-the-serge/bf-05-service-wont-start/systemd/main.mjs");
const FIXTURES = join(projectRoot, "scripts/fixtures/lab-systemd");
const TOOLS = ["systemctl", "journalctl", "systemd-analyze"];
const COMMAND_TIMEOUT_MS = 120_000;

const temporaryDirectory = async () => realpath(await mkdtemp(join(tmpdir(), "sysd-")));

function bash(args, options) {
  return new Promise((resolve) => {
    execFile("bash", args, { timeout: COMMAND_TIMEOUT_MS, ...options }, (error, stdout, stderr) => resolve({ exit: error?.code ?? (error ? 1 : 0), stdout, stderr }));
  });
}

/**
 * A machine of its own: directories, the three commands and a daemon. Throws
 * before it runs any of them if bash would find other ones, such as this
 * computer's real systemctl when temporary files may not be executed.
 */
async function startMachine(t, { mode = 0o755, path = process.env.PATH, startLimitMs = 600_000 } = {}) {
  const root = await temporaryDirectory();
  let daemon;
  let simulated = false;
  t.after(async () => {
    const crashed = daemon ? (daemon.exitCode ?? daemon.signalCode) : null;
    if (simulated && crashed === null) await run("-c", "systemctl stop myapp");
    if (daemon?.kill()) await once(daemon, "exit");
    await rm(root, { recursive: true, force: true });
    assert.equal(crashed, null, "the daemon did not survive the test");
  });

  for (const directory of ["etc/systemd/system", "opt", "bin"]) await mkdir(join(root, directory), { recursive: true });
  // The app's user is whoever runs the test, so that it can reach the app.
  await writeFile(join(root, "etc/passwd"), `myapp:x:${process.getuid()}:${process.getgid()}::/home/myapp:/usr/sbin/nologin\n`);
  for (const tool of TOOLS) {
    await writeFile(join(root, "bin", tool), `#!/bin/sh\nexec "${process.execPath}" "${SIMULATOR}" ${tool} "$@"\n`, { mode });
  }
  const env = { ...process.env, LAB_SYSTEMD_ROOT: root, LAB_SYSTEMD_START_LIMIT_MS: startLimitMs, PATH: `${join(root, "bin")}:${path}` };
  const run = (...args) => bash(args, { env, cwd: root });
  const { stdout: found } = await run("-c", `type -P ${TOOLS.join(" ")}`);
  assert.deepEqual(found.trim().split("\n"), TOOLS.map((tool) => join(root, "bin", tool)), "the simulated commands are not the ones bash finds");

  daemon = spawn(process.execPath, [SIMULATOR, "daemon"], { env, stdio: "inherit" });
  // This also waits for the daemon to listen.
  assert.match((await run("-c", "systemctl --version")).stdout, /simulated by this lab/);
  simulated = true;
  const unit = (text) => writeFile(join(root, "etc/systemd/system/myapp.service"), text);
  return { root, run, unit, sh: (command) => run("-c", command) };
}

/** Blanks what differs between two runs of the same session. */
function normalize(transcript, root = "") {
  return transcript
    .replaceAll(root || "\0", "")
    .replace(/^[A-Z][a-z]{2} \d\d [\d:]{8} \S+ /gm, "<date> <host> ")
    .replace(/^(<date> <host> (?!systemd\[)\S+)\[\d+\]:/gm, "$1[<pid>]:")
    .replace(/since .* ago$/gm, "since <when>")
    .replace(/^( +Duration: ).*/gm, "$1<time>")
    .replace(/^( +Invocation: ).*/gm, "$1<id>")
    .replace(/^( +(?:Process|Main PID): )\d+/gm, "$1<pid>")
    .replace(/([├└]─)\d+ /g, "$1<pid> ")
    .replace(/(job identifier is )\d+/g, "$1<id>")
    .replace(/[A-Z][a-z]{2} \d{4}-\d\d-\d\d [\d:]{8} UTC/g, "<when>")
    .replace(/ pid=[1-9]\d* /g, " pid=<pid> ")
    // Process counts and resource use depend on the machine.
    .replace(/^ +(Tasks|Memory|Mem peak|CPU): .*\n/gm, "");
}

describe("simulated systemd prints what systemd 257 printed", { concurrency: true }, async () => {
  const recorded = (await readFile(join(FIXTURES, "session.txt"), "utf8")).split(/^(?=# part )/m);
  assert.equal(recorded.length, 5);
  for (const [index, transcript] of recorded.entries()) {
    test(`session part ${index + 1}`, async (t) => {
      const { root, run } = await startMachine(t);
      const { stdout, stderr } = await run(join(FIXTURES, "session.sh"), String(index + 1));
      assert.equal(normalize(stdout + stderr, root), normalize(transcript));
    });
  }
});

describe("simulated systemd", { concurrency: true }, () => {
  test("says so when something is not simulated", async (t) => {
    const { sh, unit } = await startMachine(t);
    await unit("[Service]\nExecStart=/bin/sleep 60\nRestart=always\n");
    for (const command of ["systemctl mask myapp", "systemctl --user status myapp", "systemctl start myapp.timer", "journalctl --since today", "systemd-analyze blame"]) {
      const { exit, stderr } = await sh(command);
      assert.equal(exit, 1, command);
      assert.match(stderr, /^\[lab\] /, command);
    }
    for (const command of ["systemctl daemon-reload", "systemd-analyze verify myapp.service"]) {
      const { exit, stderr } = await sh(command);
      assert.equal(exit, 0, command);
      assert.match(stderr, /^\[lab\] .*myapp\.service:3: 'Restart' is misspelled or not simulated here, ignoring\.$/m, command);
    }
  });

  test("gives up on a program the service's user may not run", async (t) => {
    const { root, sh, unit } = await startMachine(t);
    // Not this process's user, whom mode 0700 would not stop.
    await writeFile(join(root, "etc/passwd"), "other:x:54321:54321::/:/bin/sh\n");
    await writeFile(join(root, "opt/app.sh"), "#!/bin/sh\nsleep 60\n", { mode: 0o700 });
    await unit(`[Service]\nType=exec\nUser=other\nExecStart=${root}/opt/app.sh\n`);
    assert.equal((await sh("systemctl start myapp")).exit, 1);
    assert.match((await sh("journalctl -u myapp")).stdout, /Failed at step EXEC spawning .*: Permission denied/);
  });

  test("follows the journal until it is interrupted", async (t) => {
    const { root, sh, unit } = await startMachine(t);
    await unit(`[Service]\nExecStart=/bin/sh -c "echo first; until [ -e ${root}/go ]; do sleep 0.1; done; echo second; sleep 60"\n`);
    const { stdout } = await sh(`systemctl start myapp
      journalctl -f -u myapp -o cat > log &
      until grep -q first log; do sleep 0.1; done
      touch go
      until grep -q second log; do sleep 0.1; done
      kill $!; cat log`);
    assert.match(stdout, /first\nsecond\n$/);
  });

  test("stops everything a service started", async (t) => {
    const { sh, unit } = await startMachine(t);
    await unit('[Service]\nExecStart=/bin/sh -c "sleep 60.25 & wait"\n');
    await sh("systemctl start myapp; until systemctl status myapp | grep -q 'sleep 60\\.25$'; do sleep 0.1; done");
    const group = (await sh("systemctl show myapp -P MainPID")).stdout.trim();
    assert.match(group, /^[1-9]\d*$/);
    assert.equal((await sh("systemctl stop myapp")).exit, 0);
    // The processes are gone once init has reaped them.
    await sh(`while kill -0 -- -${group}; do sleep 0.1; done`);
    assert.throws(() => process.kill(-Number(group), 0), { code: "ESRCH" });
  });

  test("survives a reader that leaves early", async (t) => {
    const { sh, unit } = await startMachine(t);
    await unit('[Service]\nExecStart=/bin/sh -c "seq 3000; sleep 60"\n');
    const state = "systemctl show myapp -p MainPID -p ActiveState; journalctl -u myapp | wc -l";
    await sh("systemctl start myapp; until journalctl -u myapp -o cat | grep -x 3000; do sleep 0.1; done");
    const before = (await sh(state)).stdout;
    assert.match(before, /^MainPID=[1-9]\d*\nActiveState=active\n *3001\n$/);
    for (let reader = 0; reader < 5; reader += 1) await sh("journalctl -u myapp | head -1; systemctl status -n 3000 myapp myapp | head -1");
    assert.equal((await sh(state)).stdout, before);
  });

  // Root can read such a program, unless it has no capabilities, as in a session.
  test("runs a program that it may not read", { skip: process.getuid() === 0 && "needs a user other than root" }, async (t) => {
    const { root, sh, unit } = await startMachine(t);
    await writeFile(join(root, "opt/app.sh"), "#!/usr/bin/env bash\nsleep 60\n", { mode: 0o111 });
    for (const type of ["exec", "simple"]) {
      await unit(`[Service]\nType=${type}\nExecStart=${root}/opt/app.sh\n`);
      await sh("systemctl daemon-reload");
      assert.deepEqual(await sh("systemctl start myapp"), { exit: 0, stdout: "", stderr: "" }, type);
      await sh("while systemctl is-active myapp; do sleep 0.1; done");
      assert.equal((await sh("systemctl show myapp -P MainPID,ActiveState,ExecMainStatus")).stdout, "0\n126\nfailed\n", type);
      assert.equal((await sh("systemctl stop myapp")).exit, 0, type);
    }
  });

  test("does not wait for a unit file that never ends", async (t) => {
    const { sh } = await startMachine(t);
    await sh("mkfifo etc/systemd/system/myapp.service");
    for (const command of ["systemctl status myapp", "systemctl start myapp", "systemd-analyze verify myapp.service"]) {
      assert.match((await sh(command)).stderr, /myapp\.service (could not be found|not found)\.$/m, command);
    }
  });

  test("counts starts from the first one, in an interval that does not slide", async (t) => {
    const { sh, unit } = await startMachine(t, { startLimitMs: 2_000 });
    await unit("[Service]\nExecStart=/bin/sleep 60\n");
    const restart = "systemctl restart myapp || exit 1";
    // On a slow machine more of these fall outside the interval, which also passes.
    const { exit, stderr } = await sh(`${restart}; sleep 1; for _ in 1 2 3 4; do ${restart}; done; sleep 1.1; ${restart}; ${restart}`);
    assert.equal(exit, 0, stderr);
  });

  test("never falls back on this computer's own commands", async (t) => {
    const own = await temporaryDirectory();
    t.after(() => rm(own, { recursive: true, force: true }));
    for (const tool of TOOLS) await writeFile(join(own, tool), `#!/bin/sh\necho "${tool} $@" >> "${own}/calls"\n`, { mode: 0o755 });
    const path = `${own}:${process.env.PATH}`;
    await assert.rejects(startMachine(t, { mode: 0o644, path }), /the simulated commands are not the ones bash finds/);
    const { exit, stderr } = await bash([join(FIXTURES, "session.sh")], { env: { ...process.env, PATH: path, LAB_SYSTEMD_ROOT: own } });
    assert.equal(exit, 1);
    assert.match(stderr, /systemctl is not the simulated one/);
    assert.equal(existsSync(join(own, "calls")), false);
  });
});
