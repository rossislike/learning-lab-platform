// Unit files, and the questions systemd asks the filesystem about them.

import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";

// The tests run outside a container and point this at a temporary directory.
export const ROOT = process.env.LAB_SYSTEMD_ROOT ?? "";
export const UNIT_DIR = `${ROOT}/etc/systemd/system`;
export const RUN_DIR = `${ROOT}/run/lab-systemd`;
export const SERVICE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const SUPPORTED_KEYS = {
  Unit: new Set(["Description", "Documentation", "After", "Before", "Wants", "Requires"]),
  Service: new Set(["Type", "User", "WorkingDirectory", "ExecStart"]),
  Install: new Set(["WantedBy"]),
};
const SUPPORTED_TYPES = new Set(["simple", "exec"]);

const ERRORS = {
  ENOENT: { number: 2, text: "No such file or directory" },
  ESRCH: { number: 3, text: "No such process" },
  ENOEXEC: { number: 8, text: "Exec format error" },
  EACCES: { number: 13, text: "Permission denied" },
  ENOTDIR: { number: 20, text: "Not a directory" },
  EISDIR: { number: 21, text: "Is a directory" },
};
export const errorFor = (code) => ERRORS[code] ?? { number: 5, text: code };

/** Null for anything but a readable regular file: reading a FIFO would never end. */
export function readRegularFile(path) {
  try {
    const stats = statSync(path);
    return stats.isFile() ? { text: readFileSync(path, "utf8"), mtime: stats.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** `key = value` lines with their section; a trailing backslash continues a line. */
function parse(text, path) {
  const settings = [];
  const notes = [];
  let section = "";
  let pending = "";
  for (const [index, raw] of text.split("\n").entries()) {
    const at = `${path}:${index + 1}`;
    if (/^\s*[#;]/.test(raw)) continue;
    const line = (pending + raw).trim();
    pending = "";
    if (line.endsWith("\\")) {
      pending = `${line.slice(0, -1)} `;
      continue;
    }
    if (!line) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1];
      if (!SUPPORTED_KEYS[section]) notes.push(`[lab] ${at}: section [${section}] is not simulated here, ignoring.`);
      continue;
    }
    const equals = line.indexOf("=");
    if (equals < 0) {
      notes.push(`${at}: Missing '=', ignoring line.`);
      continue;
    }
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    if (SUPPORTED_KEYS[section]?.has(key)) settings.push({ section, key, value, at });
    // Real systemd reports only names it does not know; this lab knows fewer.
    else if (SUPPORTED_KEYS[section]) notes.push(`[lab] ${at}: '${key}' is misspelled or not simulated here, ignoring.`);
  }
  return { settings, notes };
}

/** Splits a command line, honouring quotes the way ExecStart= does. */
function splitWords(text) {
  return [...text.matchAll(/(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+))/g)].map(([, double, single, bare]) =>
    (double ?? single ?? bare).replace(/\\(["'\\])/g, "$1"),
  );
}

/** Loads a unit file; null when there is none. `problems` make it unusable. */
export function loadUnitFile(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const file = readRegularFile(path);
  if (!file) return null;
  const { settings, notes } = parse(file.text, path);
  const all = (section, key) => settings.filter((entry) => entry.section === section && entry.key === key);
  const last = (section, key) => all(section, key).at(-1);
  const invalid = [];

  // An empty ExecStart= takes back the ones before it.
  const execStarts = all("Service", "ExecStart");
  const commands = execStarts.slice(execStarts.findLastIndex(({ value }) => !value) + 1);
  const execStart = commands.at(-1);
  const command = splitWords(execStart?.value ?? "");
  if (/^[-@:+!|]/.test(command[0])) {
    notes.push(`[lab] ${execStart.at}: the prefix in '${command[0]}' is not simulated here, ignoring it.`);
    command[0] = command[0].replace(/^[-@:+!|]+/, "");
  }
  if (command[0]?.includes("/") && !isAbsolute(command[0])) {
    invalid.push(`${execStart.at}: Neither a valid executable name nor an absolute path: ${command[0]}`);
  }
  for (const { value, at } of all("Service", "WorkingDirectory")) {
    if (/^[-~]/.test(value)) notes.push(`[lab] ${at}: WorkingDirectory=${value} is not simulated here; use an absolute path.`);
    else if (value && !isAbsolute(value)) invalid.push(`${at}: WorkingDirectory= path is not absolute: ${value}`);
  }

  const problems = [];
  if (invalid.length > 0) problems.push(...invalid, `${name}: Unit configuration has fatal error, unit will not be started.`);
  else if (command.length === 0) problems.push(`${name}: Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.`);
  else if (commands.length > 1) problems.push(`${name}: Service has more than one ExecStart= setting, which is only allowed for Type=oneshot services. Refusing.`);

  const type = last("Service", "Type")?.value || "simple";
  if (!SUPPORTED_TYPES.has(type)) notes.push(`[lab] ${last("Service", "Type").at}: Type=${type} is not simulated here; it behaves like Type=simple.`);

  return {
    path, command, notes, problems,
    mtime: file.mtime,
    type: SUPPORTED_TYPES.has(type) ? type : "simple",
    user: last("Service", "User")?.value ?? "",
    workingDirectory: last("Service", "WorkingDirectory")?.value.replace(/(?<=.)\/+$/, "") ?? "",
    description: last("Unit", "Description")?.value ?? "",
    installable: Boolean(last("Install", "WantedBy")),
  };
}

export function modifiedSince({ path, mtime }) {
  try {
    return statSync(path).mtimeMs !== mtime;
  } catch {
    return true;
  }
}

export function unitFileNames() {
  try {
    return readdirSync(UNIT_DIR).filter((name) => name.endsWith(".service"));
  } catch {
    return [];
  }
}

/** By name or number, from passwd; undefined when there is no such user. */
export function findUser(wanted) {
  const rows = (readRegularFile(`${ROOT}/etc/passwd`)?.text ?? "").split("\n").map((line) => line.split(":"));
  const row = rows.find(([name, , uid]) => name === wanted || uid === wanted);
  return row && { name: row[0], uid: Number(row[2]), gid: Number(row[3]), home: row[5], shell: row[6] };
}

/** ExecStart= may name a program without a path; systemd then searches its own. */
export function resolveProgram(program) {
  if (program.includes("/")) return program;
  const found = SERVICE_PATH.split(":").map((directory) => join(directory, program)).find((path) => !accessProblem(path));
  return found ?? program;
}

/** Whether `user` (default root) could run `path`, or enter it as a directory. */
export function accessProblem(path, { directory = false, user } = {}) {
  try {
    if (user) {
      for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
        if (!mayExecute(statSync(parent), user)) return errorFor("EACCES");
      }
    }
    const stats = statSync(path);
    if (directory && !stats.isDirectory()) return errorFor("ENOTDIR");
    if (!directory && !stats.isFile()) return errorFor(stats.isDirectory() ? "EISDIR" : "EACCES");
    return mayExecute(stats, user) ? null : errorFor("EACCES");
  } catch (error) {
    return errorFor(error.code);
  }
}

function mayExecute(stats, user) {
  if (!user || user.uid === 0) return stats.isDirectory() || (stats.mode & 0o111) !== 0;
  if (stats.uid === user.uid) return (stats.mode & 0o100) !== 0;
  if (stats.gid === user.gid) return (stats.mode & 0o010) !== 0;
  return (stats.mode & 0o001) !== 0;
}

/**
 * A text file with no `#!` line. The kernel refuses it, and so does systemd,
 * but the C library that starts programs for Node would run it with sh.
 */
export function lacksInterpreter(path) {
  const start = Buffer.alloc(512);
  let file;
  try {
    file = openSync(path, "r");
  } catch {
    return false; // Execute-only: the kernel can read it, and it decides.
  }
  try {
    const length = readSync(file, start, 0, start.length, 0);
    return start.toString("latin1", 0, 2) !== "#!" && !start.subarray(0, length).includes(0);
  } finally {
    closeSync(file);
  }
}
