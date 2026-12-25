// What the commands print, worded and laid out like systemd 257.

import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { isEnabled } from "./manager.mjs";
import { resolveProgram } from "./unit-file.mjs";

const SUB_STATE = { active: "running", failed: "failed", inactive: "dead", deactivating: "stop-sigterm" };
const DOT = { active: "●", deactivating: "●", failed: "×", inactive: "○" };
const COLOR = { active: "0;1;32", failed: "0;1;31" };
const paint = (text, code, tty) => (tty && code ? `\u001b[${code}m${text}\u001b[0m` : text);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Session containers run on UTC.
const clock = (at) => at.toISOString().slice(11, 19);
const longDate = (at) => `${DAYS[at.getUTCDay()]} ${at.toISOString().slice(0, 10)} ${clock(at)} UTC`;
const shortDate = (at) => `${MONTHS[at.getUTCMonth()]} ${String(at.getUTCDate()).padStart(2, "0")} ${clock(at)}`;

function ago(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}min ago`;
  if (minutes >= 5) return `${minutes}min ago`;
  if (minutes >= 1) return `${minutes}min ${seconds % 60}s ago`;
  return seconds >= 1 ? `${seconds}s ago` : `${ms}ms ago`;
}

function duration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const minutes = Math.floor(ms / 60_000);
  const parts = [`${Math.floor(minutes / 60)}h`, `${minutes % 60}min`, `${((ms % 60_000) / 1000).toFixed(3).replace(/\.?0+$/, "")}s`];
  return parts.filter((part) => !/^0\D/.test(part)).join(" ");
}

export function enablement({ name, config }) {
  if (isEnabled(name)) return "enabled";
  return config.installable ? "disabled" : "static";
}

function loadState({ config }) {
  if (!config) return "not-found";
  return config.problems.length > 0 ? "bad-setting" : "loaded";
}

function loadedLine({ name, config }) {
  if (!config) return `not-found (Reason: Unit ${name} not found.)`;
  if (config.problems.length > 0) return `bad-setting (Reason: Unit ${name} has a bad unit file setting.)`;
  const state = enablement({ name, config });
  return `loaded (${config.path}; ${state}${state === "static" ? "" : "; preset: enabled"})`;
}

function activeText(unit) {
  if (unit.active === "failed") return `failed (Result: ${unit.result})`;
  return `${unit.active} (${SUB_STATE[unit.active]})`;
}

function processesIn(group) {
  const { stdout } = spawnSync("ps", ["-A", "-o", "pid=,pgid=,comm="], { encoding: "utf8" });
  const { stdout: commands } = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" });
  const argsOf = new Map(commands.split("\n").map((line) => /^\s*(\d+) (.*)$/.exec(line)?.slice(1)).filter(Boolean));
  return stdout.split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+) (.*)$/.exec(line))
    .filter((match) => match && Number(match[2]) === group)
    .map(([, pid, , name]) => ({ pid: Number(pid), name: name.trim(), args: argsOf.get(pid) ?? name }));
}

export function formatStatus(unit, entries, { tty }) {
  const { config, exit } = unit;
  const color = COLOR[unit.active];
  const lines = [`${paint(DOT[unit.active], color, tty)} ${unit.name}${config?.description ? ` - ${config.description}` : ""}`];
  const row = (label, text) => lines.push(`${label.padStart(11)}: ${text}`);
  row("Loaded", loadedLine(unit));
  const since = unit.since ? ` since ${longDate(new Date(unit.since))}; ${ago(Date.now() - unit.since)}` : "";
  row("Active", `${paint(activeText(unit), color, tty)}${since}`);
  if (unit.active !== "active" && unit.duration !== undefined) row("Duration", duration(unit.duration));
  if (unit.invocation) row("Invocation", unit.invocation);
  if (exit) {
    const how = `(code=${exit.code}, ${exit.code === "killed" ? `signal=${exit.name}` : `status=${exit.status}${exit.name === "n/a" ? "" : `/${exit.name}`}`})`;
    if (exit.command) row("Process", `${exit.pid} ExecStart=${exit.command.join(" ")} ${how}`);
    row("Main PID", `${exit.pid} ${how}`);
  } else if (unit.mainPid) {
    const processes = processesIn(unit.mainPid);
    row("Main PID", `${unit.mainPid} (${processes.find(({ pid }) => pid === unit.mainPid)?.name ?? "?"})`);
    row("Tasks", processes.length);
    row("CGroup", `/system.slice/${unit.name}`);
    processes.forEach(({ pid, args }, index) => lines.push(`${" ".repeat(13)}${index === processes.length - 1 ? "└─" : "├─"}${pid} ${args}`));
  }
  if (entries.length > 0) lines.push("", ...entries.map((entry) => formatEntry(entry, { tty })));
  return lines.join("\n");
}

/** The command and its last run, which systemd forgets when it reloads. */
function execStart({ config, exit, mainPid, startedAt }) {
  if (!config?.command.length) return undefined;
  const ended = exit?.command ? exit : undefined;
  const pid = ended?.pid ?? (startedAt ? mainPid : 0);
  const time = (at) => `[${at ? longDate(new Date(at)) : "n/a"}]`;
  let status = "0/0";
  if (ended) status = ended.code === "killed" ? `${ended.status}/${ended.name}` : ended.status;
  return `{ path=${resolveProgram(config.command[0])} ; argv[]=${config.command.join(" ")} ; ignore_errors=no ; start_time=${time(startedAt)} ; stop_time=${time(ended?.at)} ; pid=${pid} ; code=${ended?.code ?? "(null)"} ; status=${status} }`;
}

/** Undefined for what systemd leaves out. */
export function properties(unit, needsReload) {
  const { config, exit } = unit;
  return {
    Type: config?.type ?? "",
    MainPID: unit.mainPid,
    Result: unit.result,
    ExecMainPID: unit.mainPid || (exit?.pid ?? 0),
    ExecMainCode: exit ? { exited: 1, killed: 2 }[exit.code] : 0,
    ExecMainStatus: exit?.status ?? 0,
    ExecStart: execStart(unit),
    WorkingDirectory: config?.workingDirectory ?? "",
    User: config?.user ?? "",
    Id: unit.name,
    Description: config?.description || unit.name,
    LoadState: loadState(unit),
    ActiveState: unit.active,
    SubState: SUB_STATE[unit.active],
    FragmentPath: config?.path ?? "",
    UnitFileState: config ? enablement(unit) : "",
    StateChangeTimestamp: unit.since ? longDate(new Date(unit.since)) : "",
    NeedDaemonReload: needsReload ? "yes" : "no",
  };
}

export function formatList(units, { failed, all }) {
  const header = ["UNIT", "LOAD", "ACTIVE", "SUB", "DESCRIPTION"];
  const rows = units.map((unit) => [unit.name, loadState(unit), unit.active, SUB_STATE[unit.active], unit.config?.description || unit.name]);
  const widths = header.map((_, column) => Math.max(...[header, ...rows].map((row) => row[column].length)));
  const line = (row) => row.map((cell, column) => (column === 4 ? cell : cell.padEnd(widths[column]))).join(" ");
  const legend = [
    "",
    "Legend: LOAD   → Reflects whether the unit definition was properly loaded.",
    "        ACTIVE → The high-level unit activation state, i.e. generalization of SUB.",
    "        SUB    → The low-level unit activation state, values depend on unit type.",
  ];
  return [
    `  ${line(header)}`,
    ...rows.map((row) => `${row[2] === "failed" || row[1] !== "loaded" ? "●" : " "} ${line(row)}`),
    ...(rows.length > 0 ? legend : []),
    "",
    `${rows.length} loaded units listed.${failed || all ? "" : " Pass --all to see loaded but inactive units, too."}`,
    ...(failed && !all ? [] : ["To show all installed unit files use 'systemctl list-unit-files'."]),
  ].join("\n");
}

export function formatEntry(entry, { tty = false, explain = false, bare = false } = {}) {
  let color;
  if (entry.priority <= 3) color = "0;1;31";
  else if (entry.priority === 4) color = "0;1;38;5;185";
  else if (entry.priority === 5) color = "0;1;39";
  const message = paint(entry.message, color, tty);
  const line = bare ? message : `${shortDate(new Date(entry.at))} ${hostname()} ${entry.ident}[${entry.pid}]: ${message}`;
  return explain && entry.about ? `${line}\n${explanation(entry.about)}` : line;
}

/** The message catalog entry `journalctl -x` adds under a line. */
function explanation({ kind, unit, jobId, ...about }) {
  const start = `A start job for unit ${unit}`;
  const stop = `A stop job for unit ${unit}`;
  const [subject, ...paragraphs] = {
    starting: [`${start} has begun execution`, `${start} has begun execution.`, `The job identifier is ${jobId}.`],
    started: [`${start} has finished successfully`, `${start} has finished successfully.`, `The job identifier is ${jobId}.`],
    "start-failed": [`${start} has failed`, `${start} has finished with a failure.`, `The job identifier is ${jobId} and the job result is failed.`],
    stopping: [`${stop} has begun execution`, `${stop} has begun execution.`, `The job identifier is ${jobId}.`],
    stopped: [`${stop} has finished`, `${stop} has finished.`, `The job identifier is ${jobId} and the job result is done.`],
    succeeded: ["Unit succeeded", `The unit ${unit} has successfully entered the 'dead' state.`],
    failed: ["Unit failed", `The unit ${unit} has entered the 'failed' state with result '${about.result}'.`],
    exited: ["Unit process exited", `An ExecStart= process belonging to unit ${unit} has exited.`, `The process' exit code is '${about.code}' and its exit status is ${about.status}.`],
    "not-executed": [
      `Process ${about.program} could not be executed`,
      `The process ${about.program} could not be executed and failed.`,
      `The error number returned by this process is ${about.errorNumber}.`,
    ],
  }[kind];
  return [`Subject: ${subject}`, "Defined-By: systemd", "Support: https://www.debian.org/support", ...paragraphs.flatMap((text) => ["", text])]
    .map((text) => `░░ ${text}`)
    .join("\n");
}
