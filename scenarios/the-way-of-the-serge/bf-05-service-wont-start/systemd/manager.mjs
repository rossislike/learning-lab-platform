// The part of PID 1 that loads units, runs services and keeps the journal.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { SERVICE_PATH, UNIT_DIR, accessProblem, errorFor, findUser, lacksInterpreter, loadUnitFile, modifiedSince, resolveProgram, unitFileNames } from "./unit-file.mjs";

// The tests change the interval, so that a slow machine fits five starts in it.
const START_LIMIT = { burst: 5, intervalMs: Number(process.env.LAB_SYSTEMD_START_LIMIT_MS ?? 10_000) };
const STOP_TIMEOUT_MS = 90_000;
const OUTPUT_GRACE_MS = 100;
const JOURNAL_MAX = 5_000;
const WANTS_DIR = join(UNIT_DIR, "multi-user.target.wants");

const EXIT_NAMES = {
  0: "SUCCESS", 1: "FAILURE", 2: "INVALIDARGUMENT", 3: "NOTIMPLEMENTED", 4: "NOPERMISSION", 5: "NOTINSTALLED", 6: "NOTCONFIGURED", 7: "NOTRUNNING",
  200: "CHDIR", 203: "EXEC", 217: "USER",
};
const CLEAN_SIGNALS = new Set(["SIGTERM", "SIGINT", "SIGHUP", "SIGPIPE"]);

// Not existsSync: the link stays when its unit file is deleted.
export const isEnabled = (name) => lstatSync(join(WANTS_DIR, name), { throwIfNoEntry: false }) !== undefined;
export const needsReload = (unit) => Boolean(unit.config) && modifiedSince(unit.config);
const title = (unit) => (unit.config?.description ? `${unit.name} - ${unit.config.description}` : unit.name);

export class Manager {
  journal = [];
  #units = new Map();
  #followers = new Set();
  #queue = Promise.resolve();
  #jobId = 0;

  /** Start and stop jobs run one at a time, in the order they were asked for. */
  job(run) {
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => {});
    return result;
  }

  // --- Journal

  /** Priorities as systemd logs them: 3 error, 4 warning, 5 notice, 6 info. */
  #log(unit, message, { ident = "systemd", pid = 1, priority = 6, about } = {}) {
    const entry = { at: Date.now(), unit: unit.name, invocation: unit.invocation, ident, pid, priority, message, about: about && { unit: unit.name, ...about } };
    this.journal.push(entry);
    if (this.journal.length > JOURNAL_MAX) this.journal.shift();
    for (const follower of this.#followers) follower(entry);
  }

  follow(follower) {
    this.#followers.add(follower);
    return () => this.#followers.delete(follower);
  }

  // --- Units in memory

  /**
   * A unit as systemd sees it. A running, failed or enabled unit stays in
   * memory with the configuration it was loaded with; that is why edits need
   * `daemon-reload`. Any other unit is forgotten, so its file is read afresh.
   */
  lookup(name) {
    const known = this.#units.get(name);
    if (known?.config && (known.active !== "inactive" || isEnabled(name))) return known;
    if (known && known.active !== "inactive") {
      this.#loadConfig(known);
      return known;
    }
    this.#units.delete(name);
    const unit = { name, active: "inactive", result: "success", mainPid: 0, exit: null, startedAt: null, limit: null };
    this.#loadConfig(unit);
    if (!unit.config) return null;
    this.#units.set(name, unit);
    return unit;
  }

  #loadConfig(unit) {
    unit.config = loadUnitFile(join(UNIT_DIR, unit.name));
    for (const problem of unit.config?.problems ?? []) this.#log(unit, problem, { priority: 3 });
  }

  all() {
    return [...new Set([...this.#units.keys(), ...unitFileNames()])].map((name) => this.lookup(name)).filter(Boolean);
  }

  reload() {
    for (const [name, unit] of this.#units) {
      if (unit.active === "inactive" && !isEnabled(name)) {
        this.#units.delete(name);
        continue;
      }
      this.#loadConfig(unit);
      unit.startedAt = null;
      if (unit.exit) unit.exit.command = null;
    }
  }

  /** False when systemd has nothing in memory to reset. */
  resetFailed(name) {
    const unit = this.#units.get(name);
    if (!unit || (unit.active === "inactive" && !isEnabled(name))) return false;
    unit.limit = null;
    if (unit.active === "failed") {
      unit.result = "success";
      this.#setActive(unit, "inactive");
    }
    return true;
  }

  /** Like disable(), reloads every unit, and returns the link when that changed. */
  enable(name) {
    const link = join(WANTS_DIR, name);
    const changed = !isEnabled(name);
    if (changed) {
      mkdirSync(WANTS_DIR, { recursive: true });
      symlinkSync(join(UNIT_DIR, name), link);
    }
    this.reload();
    return changed ? link : null;
  }

  disable(name) {
    const link = join(WANTS_DIR, name);
    const changed = isEnabled(name);
    if (changed) unlinkSync(link);
    this.reload();
    return changed ? link : null;
  }

  // --- Starting and stopping

  /** Resolves to true when the start job succeeded. */
  async start(unit) {
    if (unit.active === "active") return true;
    const { config } = unit;
    const jobId = this.#nextJob();

    // The interval begins with the first start that counts, and does not slide.
    if (!unit.limit || Date.now() - unit.limit.since > START_LIMIT.intervalMs) unit.limit = { since: Date.now(), starts: 0 };
    if (unit.limit.starts >= START_LIMIT.burst) {
      this.#log(unit, `${unit.name}: Start request repeated too quickly.`, { priority: 4 });
      if (unit.result === "success") unit.result = "start-limit-hit";
      this.#enterFailed(unit);
      this.#logStartFailed(unit, jobId);
      return false;
    }
    unit.limit.starts += 1;
    Object.assign(unit, { invocation: randomBytes(16).toString("hex"), result: "success", exit: null, startedAt: Date.now() });
    const user = config.user ? findUser(config.user) : undefined;
    const problem = this.#findProblem(config, user);

    // Type=exec waits until the program runs. Type=simple reports success as
    // soon as systemd has forked, before it knows whether that will work.
    const waits = config.type === "exec";
    const started = () => {
      this.#setActive(unit, "active");
      this.#log(unit, `Started ${title(unit)}.`, { about: { kind: "started", jobId } });
    };
    if (waits) this.#log(unit, `Starting ${title(unit)}...`, { about: { kind: "starting", jobId } });
    else started();

    const child = problem ? null : await this.#launch(unit, user);
    if (!child?.pid) {
      this.#logSpawnFailed(unit, problem ?? execProblem(config.command[0], errorFor(child.code)));
      unit.result = "exit-code";
      this.#enterFailed(unit);
      if (waits) this.#logStartFailed(unit, jobId);
      return !waits;
    }
    unit.mainPid = child.pid;
    if (waits) started();
    this.#supervise(unit, child);
    return true;
  }

  /** What stops systemd between forking and running the program, if anything. */
  #findProblem({ user: userName, workingDirectory, command: [program] }, user) {
    if (userName && !user) {
      const error = errorFor("ESRCH");
      return { status: 217, error, detail: `Failed to determine user credentials: ${error.text}` };
    }
    const directoryError = workingDirectory && accessProblem(workingDirectory, { directory: true, user });
    if (directoryError) return { status: 200, error: directoryError, detail: `Changing to the requested working directory failed: ${directoryError.text}` };
    const path = resolveProgram(program);
    const error = accessProblem(path, { user });
    if (error) return { status: 203, error, detail: `Unable to locate executable '${program}': ${error.text}` };
    return lacksInterpreter(path) ? execProblem(program, errorFor("ENOEXEC")) : null;
  }

  /** The running process, or the error that kept it from running. */
  #launch({ config, invocation }, user) {
    const [program, ...args] = config.command;
    return new Promise((resolve) => {
      const child = spawn(resolveProgram(program), args, {
        argv0: program,
        cwd: config.workingDirectory || "/",
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: SERVICE_PATH,
          LANG: "C.UTF-8",
          INVOCATION_ID: invocation,
          ...(user && { USER: user.name, LOGNAME: user.name, HOME: user.home, SHELL: user.shell }),
        },
      });
      child.once("spawn", () => resolve(child));
      child.once("error", resolve);
    }).catch((error) => error); // spawn() throws some errors and emits others.
  }

  #supervise(unit, child) {
    const from = { ident: basename(unit.config.command[0]), pid: child.pid };
    const outputs = [child.stdout, child.stderr].map((stream) =>
      createInterface({ input: stream }).on("line", (line) => this.#log(unit, line, from)),
    );
    const command = unit.config.command;
    unit.stopped = new Promise((resolve) => {
      const closed = new Promise((done) => child.once("close", done));
      child.once("exit", async (code, signal) => {
        signalGroup(child.pid, "SIGKILL");
        // Log what it wrote before the line that says it exited, but do not
        // wait for a process that left the group and still holds the pipe.
        await Promise.race([closed, new Promise((done) => setTimeout(done, OUTPUT_GRACE_MS))]);
        for (const output of outputs) output.close();
        this.#ended(unit, { pid: child.pid, command, ...describeExit(code, signal) }, CLEAN_SIGNALS.has(signal) || code === 0);
        resolve();
      });
    });
  }

  #ended(unit, exit, clean) {
    unit.mainPid = 0;
    if (clean) unit.exit = { ...exit, at: Date.now() };
    if (clean && unit.result === "success") {
      this.#log(unit, `${unit.name}: Deactivated successfully.`, { about: { kind: "succeeded" } });
      this.#setActive(unit, "inactive");
      return;
    }
    if (!clean) this.#logExited(unit, exit);
    if (unit.result === "success") unit.result = exit.code === "killed" ? "signal" : "exit-code";
    this.#enterFailed(unit);
  }

  async stop(unit) {
    if (unit.active !== "active") return;
    const jobId = this.#nextJob();
    const { mainPid } = unit;
    unit.active = "deactivating";
    this.#log(unit, `Stopping ${title(unit)}...`, { about: { kind: "stopping", jobId } });
    signalGroup(mainPid, "SIGTERM");
    const timeout = setTimeout(() => {
      this.#log(unit, `${unit.name}: State 'stop-sigterm' timed out. Killing.`, { priority: 4 });
      unit.result = "timeout";
      signalGroup(mainPid, "SIGKILL");
    }, STOP_TIMEOUT_MS);
    await unit.stopped;
    clearTimeout(timeout);
    this.#log(unit, `Stopped ${title(unit)}.`, { about: { kind: "stopped", jobId } });
  }

  #nextJob() {
    this.#jobId += 1;
    return this.#jobId;
  }

  #setActive(unit, active) {
    const now = Date.now();
    if (active === "active") unit.activeSince = now;
    else if (unit.activeSince) {
      unit.duration = now - unit.activeSince;
      unit.activeSince = null;
    }
    unit.active = active;
    unit.since = now;
  }

  #enterFailed(unit) {
    this.#log(unit, `${unit.name}: Failed with result '${unit.result}'.`, { priority: 4, about: { kind: "failed", result: unit.result } });
    this.#setActive(unit, "failed");
  }

  #logStartFailed(unit, jobId) {
    this.#log(unit, `Failed to start ${title(unit)}.`, { priority: 3, about: { kind: "start-failed", jobId } });
  }

  #logSpawnFailed(unit, { status, error, detail }) {
    const { command } = unit.config;
    const [program] = command;
    // A process that ran and is gone, so its ID is a believable one.
    const { pid } = spawnSync("true");
    // The forked process is named after the last 8 characters of the program.
    const from = { ident: `(${basename(program).slice(-8)})`, pid, priority: 3 };
    const about = { kind: "not-executed", program, errorNumber: error.number };
    this.#log(unit, `${unit.name}: ${detail}`, { ...from, about: status === 203 ? about : undefined });
    this.#log(unit, `${unit.name}: Failed at step ${EXIT_NAMES[status]} spawning ${program}: ${error.text}`, { ...from, about });
    this.#logExited(unit, { pid, command, ...describeExit(status, null) });
  }

  #logExited(unit, exit) {
    unit.exit = { ...exit, at: Date.now() };
    this.#log(unit, `${unit.name}: Main process exited, code=${exit.code}, status=${exit.status}/${exit.name}`, {
      priority: 5,
      about: { kind: "exited", code: exit.code, status: exit.status },
    });
  }
}

const execProblem = (program, error) => ({ status: 203, error, detail: `Failed to execute ${program}: ${error.text}` });

function describeExit(code, signal) {
  if (signal) return { code: "killed", status: constants.signals[signal], name: signal.replace("SIG", "") };
  return { code: "exited", status: code, name: EXIT_NAMES[code] ?? "n/a" };
}

/** A service is its whole process group: the shell and whatever it started. */
function signalGroup(pid, signal) {
  if (!(pid > 1)) return; // kill(-0) would hit this daemon, and kill(-1) everything.
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
  }
}
