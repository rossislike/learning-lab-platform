// What the scenario shell says and allows right now, as one pure function of
// the session, gateway access and the agent's readiness. No React or Convex
// imports, so it runs under `node --test` (src/lib/shellStatus.test.mjs).

import type { AgentSummary } from "./gateway";
import type { SessionPhase } from "./sessionState";

export type ShellInput = {
  phase: SessionPhase;
  /** Status of the live session, null when there is none. */
  sessionStatus: string | null;
  /** The live session's pod is up and has a workspace URL. */
  usable: boolean;
  access: { state: "none" | "bootstrapping" | "granted" | "failed" };
  agent: AgentSummary | null;
  /** The session is being replaced by a new one. */
  restarting: boolean;
};

export type ShellFailure = { message: string; output: string };

export type ShellStatus = {
  /** One short line for the workspace bar and the instructions footer. */
  text: string;
  /** START, NEXT and FINISH can be pressed. */
  canAct: boolean;
  startLabel: string;
  /** The terminal, editor and preview may connect. */
  connect: boolean;
  /** The environment (or part of it) is broken: what to tell the learner, plus the raw output. */
  failure: ShellFailure | null;
};

const FAILURES: Record<string, string> = {
  setup: "Setting up this scenario failed, so its steps cannot start. Stop this session and start a new one.",
  editor: "The editor stopped working. The terminal and the checks still work; stop this session and start a new one to get the editor back.",
  preview: "The preview stopped working. The terminal and the checks still work; stop this session and start a new one to get the preview back.",
};

const FAILED_TEXT: Record<string, string> = {
  setup: "Scenario setup failed.",
  editor: "The editor stopped working.",
  preview: "The preview stopped working.",
};

/** What the editor or preview tab says while it has nothing to show. */
export function framePlaceholder(frame: "editor" | "preview", agent: AgentSummary | null) {
  if (agent?.[frame].status === "failed") return FAILED_TEXT[frame];
  if (frame === "preview" && agent?.setup.status === "failed") return FAILED_TEXT.setup;
  if (frame === "preview" && agent?.setup.status === "running") return "Installing dependencies…";
  return `Starting the ${frame}…`;
}

function isSetupDone(agent: AgentSummary) {
  return agent.setup.status === "passed" || agent.setup.status === "none";
}

function describe(input: ShellInput): string {
  const { phase, sessionStatus, access, agent, restarting } = input;
  if (phase === "blocked") return "Another session is active.";
  if (phase === "request-error") return "Could not start a session.";
  if (phase === "ended") return "This session has ended.";
  if (phase === "idle") return "No session.";
  if (phase === "unavailable") return "This scenario is no longer available.";
  if (!sessionStatus) return "Requesting a session…";
  if (sessionStatus === "requested" || sessionStatus === "starting") return "Starting the environment…";
  if (sessionStatus === "stopping") return restarting ? "Restarting…" : "Stopping…";
  if (access.state === "failed") return "Could not connect to the workspace.";
  if (access.state !== "granted") return "Connecting to the workspace…";
  if (!agent) return "Preparing the scenario…";
  if (agent.phase === "failed") return FAILED_TEXT[agent.failure?.component ?? ""] ?? "The environment failed.";
  if (agent.setup.status === "running" || agent.setup.status === "pending") return "Setting up the scenario…";
  if (agent.phase !== "ready") return "Preparing the scenario…";
  if (agent.preview.enabled && agent.preview.status !== "running") return "Ready — preview starting…";
  return "Ready.";
}

export function deriveShellStatus(input: ShellInput): ShellStatus {
  const { phase, sessionStatus, access, agent } = input;
  const connect = input.usable && access.state === "granted";
  // A crashed editor or preview leaves the terminal and the checks working,
  // so only a failed setup keeps the learner from moving on.
  const canAct = Boolean(
    connect && agent && isSetupDone(agent) && (agent.phase === "ready" || agent.phase === "failed")
  );
  const failed = connect && agent?.phase === "failed" ? agent.failure ?? { component: "", output: "" } : null;
  const preparing = phase === "requesting" || (phase === "live" && sessionStatus !== "stopping");
  return {
    text: describe(input),
    canAct,
    connect,
    failure: failed
      ? {
          message: FAILURES[failed.component] ?? "The environment failed. Stop this session and start a new one.",
          output: failed.output,
        }
      : null,
    startLabel: canAct
      ? "START"
      : failed
        ? failed.component === "setup" ? "SETUP FAILED" : "UNAVAILABLE"
        : preparing && access.state !== "failed" ? "PREPARING…" : "START",
  };
}
