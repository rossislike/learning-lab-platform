// systemctl, journalctl and systemd-analyze. Each returns its exit code and
// writes through `io`. Anything not simulated is refused with a "[lab]" line.

import { basename, join, matchesGlob, resolve } from "node:path";
import { enablement, formatEntry, formatList, formatStatus, properties } from "./format.mjs";
import { isEnabled, needsReload } from "./manager.mjs";
import { UNIT_DIR, accessProblem, loadUnitFile, readRegularFile, resolveProgram, unitFileNames } from "./unit-file.mjs";

const NOT_SIMULATED = new Set([
  "cancel", "clean", "daemon-reexec", "edit", "emergency", "freeze", "get-default", "halt", "help", "is-system-running", "isolate", "kexec", "kill", "link",
  "list-dependencies", "list-jobs", "list-machines", "list-paths", "list-sockets", "list-timers", "list-unit-files", "log-level", "mask", "poweroff",
  "preset", "reboot", "reenable", "reload", "reload-or-restart", "rescue", "revert", "set-default", "set-environment", "set-property", "show-environment",
  "suspend", "thaw", "try-reload-or-restart", "try-restart", "unmask", "whoami",
]);

const changedOnDisk = (name) =>
  `Warning: The unit file, source configuration file or drop-ins of ${name} changed on disk. Run 'systemctl daemon-reload' to reload units.`;

const NO_INSTALL_SECTION = `The unit files have no installation config (WantedBy=, RequiredBy=, UpheldBy=,
Also=, or Alias= settings in the [Install] section, and DefaultInstance= for
template units). This means they are not meant to be enabled or disabled using systemctl.
 
Possible reasons for having these kinds of units are:
• A unit may be statically enabled by being symlinked from another unit's
  .wants/, .requires/, or .upholds/ directory.
• A unit's purpose may be to act as a helper for some other unit which has
  a requirement dependency on it.
• A unit may be started when needed via activation (socket, path, timer,
  D-Bus, udev, scripted systemctl call, ...).
• In case of template units, the unit is meant to be enabled with some
  instance name specified.`;

/**
 * Reads options from `spec` ({ "-n": "lines", "--lines": "lines" }); names in
 * `withValue` take one. Combined short options work, as in `journalctl -xeu X`.
 */
function parseOptions(tool, argv, spec, withValue, optionalValue = () => false) {
  const options = {};
  const words = [];
  const queue = [...argv];
  while (queue.length > 0) {
    const arg = queue.shift();
    if (!arg.startsWith("-") || arg === "-") {
      words.push(arg);
      continue;
    }
    const long = arg.startsWith("--");
    const equals = arg.indexOf("=");
    let flag = arg.slice(0, 2);
    let attached = arg.slice(2) || undefined;
    if (long) [flag, attached] = equals < 0 ? [arg, undefined] : [arg.slice(0, equals), arg.slice(equals + 1)];
    const name = spec[flag];
    if (!name) return { error: `[lab] ${tool} ${long ? flag : arg} is not simulated in this lab.` };
    if (!withValue.has(name)) {
      options[name] = true;
      if (attached !== undefined && !long) queue.unshift(`-${attached}`);
      continue;
    }
    if (attached === undefined && queue.length > 0 && (!optionalValue(name) || /^(\d+|all)$/.test(queue[0]))) attached = queue.shift();
    if (attached === undefined && !optionalValue(name)) {
      return { error: `${tool}: option ${long ? `'${flag}' ` : ""}requires an argument${long ? "" : ` -- '${flag[1]}'`}` };
    }
    options[name] = [...(options[name] ?? []), attached];
  }
  return { options, words };
}

/** `-n` as a number of lines; undefined when it was not given, null when it is not a number. */
function lineCount(values) {
  if (!values) return undefined;
  const value = values.at(-1) ?? "10";
  if (value === "all") return Infinity;
  return /^\d+$/.test(value) ? Number(value) : null;
}
const lastOf = (entries, count) => (count === 0 ? [] : entries.slice(-count));

const SYSTEMCTL_OPTIONS = {
  "-p": "property", "--property": "property", "-P": "bareProperty", "--value": "value", "-n": "lines", "--lines": "lines", "--now": "now",
  "--failed": "failed", "-a": "all", "--all": "all", "-q": "quiet", "--quiet": "quiet", "--version": "version",
  "--no-pager": "ignored", "-l": "ignored", "--full": "ignored", "--system": "ignored",
};
const SYSTEMCTL_VALUES = new Set(["property", "bareProperty", "lines"]);

export async function systemctl(manager, argv, io) {
  const { error, options, words } = parseOptions("systemctl", argv, SYSTEMCTL_OPTIONS, SYSTEMCTL_VALUES);
  if (error) return refuse(io, error);
  if (options.version) return io.out("systemd 257 (simulated by this lab)"), 0;
  options.lines = lineCount(options.lines) ?? 10;
  const [verb = "list-units", ...targets] = words;

  if (verb === "daemon-reload") {
    if (targets.length > 0) return refuse(io, "Too many arguments.");
    manager.reload();
    for (const name of unitFileNames()) printNotes(loadUnitFile(join(UNIT_DIR, name)), io);
    return 0;
  }
  if (verb === "list-units") return listUnits(manager, targets, options, io);
  if (verb === "reset-failed" && targets.length === 0) {
    for (const unit of manager.all()) manager.resetFailed(unit.name);
    return 0;
  }
  if (NOT_SIMULATED.has(verb)) return refuse(io, `[lab] systemctl ${verb} is not simulated in this lab.`);
  const run = Object.hasOwn(VERBS, verb) && VERBS[verb];
  if (!run) return refuse(io, `Unknown command verb '${verb}'.`);
  if (targets.length === 0) {
    return refuse(io, verb === "status" || verb === "show" ? `[lab] Name a service, for example: systemctl ${verb} myapp` : "Too few arguments.");
  }

  const exits = [];
  for (const [index, target] of targets.entries()) {
    const name = unitName(target);
    if (!name.endsWith(".service") || name.includes("/")) {
      exits.push(refuse(io, `[lab] Only services are simulated in this lab, not '${target}'.`));
      continue;
    }
    if (index > 0 && ["status", "show", "cat"].includes(verb)) io.out("");
    exits.push(await run({ manager, name, unit: manager.lookup(name), options, io }));
  }
  // `is-active a b` asks whether any of them is; elsewhere, a failure counts.
  return verb.startsWith("is-") ? Math.min(...exits) : (exits.findLast(Boolean) ?? 0);
}

const unitName = (target) => (/\.[a-z]+$/.test(target) ? target : `${target}.service`);

function refuse(io, message) {
  io.err(message);
  return 1;
}

function printNotes(config, io) {
  for (const note of config?.notes ?? []) io.err(note);
}

function listUnits(manager, patterns, options, io) {
  const units = manager.all().filter((unit) => {
    if (patterns.length > 0 && !patterns.some((pattern) => matchesGlob(unit.name, unitName(pattern)) || matchesGlob(unit.name, pattern))) return false;
    if (options.failed) return unit.active === "failed";
    return unit.active !== "inactive" || (options.all && isEnabled(unit.name));
  });
  io.out(formatList(units, options));
  return 0;
}

const startWith = (verb) => ({ manager, name, io }) => manager.job(async () => {
  const unit = manager.lookup(name);
  if (unit && needsReload(unit)) io.err(changedOnDisk(name));
  if (!unit?.config) {
    io.err(`Failed to ${verb} ${name}: Unit ${name} not found.`);
    return 5;
  }
  if (unit.config.problems.length > 0) {
    io.err(`Failed to ${verb} ${name}: Unit ${name} has a bad unit file setting.\nSee system logs and 'systemctl status ${name}' for details.`);
    return 1;
  }
  if (verb === "restart") await manager.stop(unit);
  if (await manager.start(unit)) return 0;
  const tooOften = unit.result === "start-limit-hit";
  io.err(`Job for ${name} failed because ${tooOften ? "start of the service was attempted too often" : "the control process exited with error code"}.`);
  io.err(`See "systemctl status ${name}" and "journalctl -xeu ${name}" for details.`);
  if (tooOften) io.err(`To force a start use "systemctl reset-failed ${name}"\nfollowed by "systemctl start ${name}" again.`);
  return 1;
});

const VERBS = {
  start: startWith("start"),
  restart: startWith("restart"),

  stop: ({ manager, name, io }) => manager.job(async () => {
    const unit = manager.lookup(name);
    if (!unit) {
      io.err(`Failed to stop ${name}: Unit ${name} not loaded.`);
      return 5;
    }
    await manager.stop(unit);
    // systemd looks after the stop, when it has forgotten most stopped units.
    const kept = manager.lookup(name);
    if (kept && needsReload(kept)) io.err(changedOnDisk(name));
    return 0;
  }),

  "is-active"({ unit, options, io }) {
    if (!options.quiet) io.out(unit?.active ?? "inactive");
    if (!unit) return 4;
    return unit.active === "active" ? 0 : 3;
  },

  "is-failed"({ unit, options, io }) {
    if (!options.quiet) io.out(unit?.active ?? "inactive");
    if (!unit) return 4;
    return unit.active === "failed" ? 0 : 1;
  },

  "is-enabled"({ unit, options, io }) {
    const state = unit?.config ? enablement(unit) : "not-found";
    if (!options.quiet) io.out(state);
    return { "not-found": 4, disabled: 1 }[state] ?? 0;
  },

  "reset-failed"({ manager, name, io }) {
    if (manager.resetFailed(name)) return 0;
    return refuse(io, `Failed to reset failed state of unit ${name}: Unit ${name} not loaded.`);
  },

  cat({ name, unit, io }) {
    if (!unit?.config) return refuse(io, `No files found for ${name}.`);
    if (needsReload(unit)) {
      io.err(`# Warning: ${name} changed on disk, the version systemd has loaded is outdated.
# This output shows the current version of the unit's original fragment and drop-in files.
# If fragments or drop-ins were added or removed, they are not properly reflected in this output.
# Run 'systemctl daemon-reload' to reload units.`);
    }
    const file = readRegularFile(unit.config.path);
    if (!file) return refuse(io, `Failed to cat ${unit.config.path}: No such file or directory`);
    io.out(`# ${unit.config.path}\n${file.text.replace(/\n$/, "")}`);
    return 0;
  },

  show({ name, unit, options, io }) {
    const missing = { name, config: null, active: "inactive", result: "success", mainPid: 0, exit: null };
    const all = properties(unit ?? missing, unit !== null && needsReload(unit));
    const wanted = [...(options.property ?? []), ...(options.bareProperty ?? [])].flatMap((names) => names.split(","));
    for (const [key, value] of Object.entries(all)) {
      if (value !== undefined && (wanted.length === 0 || wanted.includes(key))) io.out(options.value || options.bareProperty ? `${value}` : `${key}=${value}`);
    }
    const unknown = wanted.filter((key) => !Object.hasOwn(all, key));
    if (unknown.length > 0) io.err(`[lab] Not simulated in this lab: ${unknown.join(", ")}`);
    return 0;
  },

  status({ manager, name, unit, options, io }) {
    if (!unit) {
      io.err(`Unit ${name} could not be found.`);
      return 4;
    }
    if (needsReload(unit)) io.err(changedOnDisk(name));
    const entries = manager.journal.filter((entry) => entry.unit === name && (!unit.invocation || entry.invocation === unit.invocation));
    io.out(formatStatus(unit, lastOf(entries, options.lines), io));
    return unit.active === "active" ? 0 : 3;
  },

  async enable({ manager, name, unit, options, io }) {
    if (!unit?.config) return refuse(io, `Failed to enable unit: Unit ${name} does not exist`);
    if (!unit.config.installable) io.err(NO_INSTALL_SECTION);
    else {
      const link = manager.enable(name);
      if (link) io.err(`Created symlink '${link}' → '${unit.config.path}'.`);
    }
    return options.now ? VERBS.start({ manager, name, io }) : 0;
  },

  async disable({ manager, name, unit, options, io }) {
    if (!unit?.config) return refuse(io, `Failed to disable unit: Unit ${name} does not exist`);
    if (!unit.config.installable) io.err(NO_INSTALL_SECTION);
    const link = manager.disable(name);
    if (link) io.err(`Removed '${link}'.`);
    return options.now ? VERBS.stop({ manager, name, io }) : 0;
  },
};

const JOURNALCTL_OPTIONS = {
  "-u": "unit", "--unit": "unit", "-n": "lines", "--lines": "lines", "-f": "follow", "--follow": "follow", "-x": "explain", "--catalog": "explain",
  "-r": "reverse", "--reverse": "reverse", "-o": "output", "--output": "output",
  "-e": "ignored", "--pager-end": "ignored", "-b": "ignored", "--boot": "ignored", "--no-pager": "ignored", "-l": "ignored", "--full": "ignored",
};
const JOURNALCTL_VALUES = new Set(["unit", "lines", "output"]);

export async function journalctl(manager, argv, io) {
  const { error, options, words } = parseOptions("journalctl", argv, JOURNALCTL_OPTIONS, JOURNALCTL_VALUES, (name) => name === "lines");
  if (error) return refuse(io, error);
  if (words.length > 0) return refuse(io, `[lab] journalctl '${words[0]}' is not simulated in this lab. Use -u to choose a service.`);
  const output = options.output?.at(-1) ?? "short";
  if (output !== "short" && output !== "cat") return refuse(io, `[lab] journalctl -o ${output} is not simulated in this lab.`);
  const lines = lineCount(options.lines);
  if (lines === null) return refuse(io, `Failed to parse --lines='${options.lines.at(-1)}'.`);

  const units = options.unit?.map(unitName);
  const wanted = (entry) => !units || units.includes(entry.unit);
  const print = (entry) => io.out(formatEntry(entry, { tty: io.tty, explain: options.explain, bare: output === "cat" }));

  const entries = lastOf(manager.journal.filter(wanted), lines ?? (options.follow ? 10 : Infinity));
  if (options.reverse) entries.reverse();
  entries.forEach(print);
  if (!options.follow) {
    if (entries.length === 0) io.out("-- No entries --");
    return 0;
  }
  const unfollow = manager.follow((entry) => wanted(entry) && print(entry));
  await io.closed;
  unfollow();
  return 0;
}

export function systemdAnalyze(_manager, argv, io) {
  const [verb, ...files] = argv.filter((arg) => arg !== "--no-pager");
  if (verb !== "verify") return refuse(io, "[lab] Only 'systemd-analyze verify FILE' is simulated in this lab.");
  if (files.length === 0) return refuse(io, "Too few arguments.");
  let exit = 0;
  for (const file of files) {
    const path = file.includes("/") ? resolve(io.cwd, file) : join(UNIT_DIR, file);
    const name = basename(path);
    const config = loadUnitFile(path);
    if (!config) {
      exit = refuse(io, `Unit ${name} not found.`);
      continue;
    }
    printNotes(config, io);
    if (config.problems.length > 0) {
      exit = refuse(io, `${config.problems.join("\n")}\nUnit ${name} has a bad unit file setting.`);
      continue;
    }
    const [program] = config.command;
    const problem = accessProblem(resolveProgram(program));
    if (problem) exit = refuse(io, `${name}: Command ${program} is not executable: ${problem.text}`);
  }
  return exit;
}
