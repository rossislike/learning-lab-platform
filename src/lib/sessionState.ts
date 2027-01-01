// Pure session-shell state: which session the scenario page is showing and
// whether it should request one. Kept free of React and Convex imports so it
// runs under `node --test` (src/lib/sessionState.test.mjs).

/** Mirrors convex/sessions.ts: statuses that hold a slot for the learner. */
export const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "requested",
  "starting",
  "running",
  "checking",
  "passed",
  "failed",
  "stopping",
]);
/** Statuses in which the pod is up and its endpoints can be used. */
export const USABLE_STATUSES: ReadonlySet<string> = new Set(["running", "checking", "passed", "failed"]);
/** Terminal statuses: the session is gone and a new one has to be requested. */
export const ENDED_STATUSES: ReadonlySet<string> = new Set(["stopped", "errored", "expired"]);

export type SessionLike = {
  _id: string;
  labId: string;
  status: string;
  workspaceUrl?: string;
  stopReason?: string;
  lastCheckSummary?: string;
};

export type SessionPhase =
  | "loading" // sessions or the scenario not loaded yet
  | "requesting" // a request is (about to be) in flight, or its session has not appeared yet
  | "request-error" // the last request failed
  | "blocked" // another scenario's session is active
  | "live" // the latest session for this scenario is active
  | "ended" // the latest session for this scenario is stopped/errored/expired
  | "unavailable" // the scenario left the catalog and has no active session here
  | "idle"; // nothing for this scenario and nothing in flight (offer to start)

/** Whether `/:area/:slug` names a scenario: the slug must exist in that area. */
export function matchScenario(lab: { area?: string } | null | undefined, area: string) {
  if (lab === undefined) return "loading";
  return lab !== null && lab.area === area ? "found" : "unknown";
}

/** The scenario after `slug` in its area's list, skipping playgrounds. */
export function nextScenario<L extends { slug: string; steps?: readonly unknown[] }>(
  labs: readonly L[] | undefined,
  slug: string
): L | null {
  const index = labs?.findIndex((lab) => lab.slug === slug) ?? -1;
  if (!labs || index < 0) return null;
  return labs.slice(index + 1).find((lab) => (lab.steps?.length ?? 0) > 0) ?? null;
}

export type SessionInput<S extends SessionLike> = {
  /** `sessions.list` result (newest first), undefined while loading. */
  sessions: readonly S[] | undefined;
  labId: string | null;
  /** The scenario is in the catalog; an archived one only shows a session that is still active. */
  available: boolean;
  /** The page already requested a session during this open (once-per-open guard). */
  requested: boolean;
  /** A `sessions.request` call is in flight. */
  inFlight: boolean;
  /** Id returned by the last successful request, until it shows up in `sessions`. */
  pendingId: string | null;
  /**
   * The last failed request, with the id of the newest session for this
   * scenario at the time it failed. It stops applying once a newer session
   * shows up (so an old error never outranks a live or later-ended session).
   */
  requestError: RequestError | null;
  /** The restart the learner asked for. It stops applying once a newer session shows up. */
  restart: RestartIntent | null;
  /** The last failed action on a session. */
  actionError: ActionError | null;
};

export type RequestError = { message: string; latestId: string | null };

/** Once this session has ended, a new one is requested. */
export type RestartIntent = {
  sessionId: string;
  /** The stop call failed, which does not say whether the server stopped the session. */
  stopFailed: boolean;
};

export type ActionError = {
  message: string;
  /** Set when stopping this session failed: the error is moot once the session stops after all. */
  stopOf?: string;
};

/** Stop reason of a restarted session; it also tells that a failed stop call did reach the server. */
export const RESTART_REASON = "Restarted by the learner";

export type SessionView<S extends SessionLike> = {
  phase: SessionPhase;
  /** Newest session for this scenario, whatever its status. */
  latest: S | null;
  /** `latest` when it is active. */
  live: S | null;
  /** `latest` when it has ended. */
  ended: S | null;
  /** An active session for a different scenario. */
  blocking: S | null;
  /** The live session's pod is up and it has a workspace URL. */
  usable: boolean;
  /** The page should call `sessions.request` now. */
  shouldRequest: boolean;
  /** Human-readable reason the latest session ended. */
  endedReason: string | null;
  /** The request error that still applies, if any. */
  requestError: string | null;
  /** The latest session is being replaced by a new one. */
  restarting: boolean;
  /** The action error that still applies, if any. */
  actionError: string | null;
};

export function endedReason(session: Pick<SessionLike, "status" | "stopReason" | "lastCheckSummary">) {
  const detail = session.stopReason ?? (session.status === "errored" ? session.lastCheckSummary : undefined);
  const base =
    session.status === "expired"
      ? "This session expired"
      : session.status === "errored"
        ? "This session failed"
        : "This session was stopped";
  return detail ? `${base}: ${detail}` : `${base}.`;
}

export function deriveSessionView<S extends SessionLike>(input: SessionInput<S>): SessionView<S> {
  const empty: SessionView<S> = {
    phase: "loading",
    latest: null,
    live: null,
    ended: null,
    blocking: null,
    usable: false,
    shouldRequest: false,
    endedReason: null,
    requestError: null,
    restarting: false,
    actionError: null,
  };
  const { sessions, labId, restart, actionError } = input;
  if (sessions === undefined || labId === null) return empty;

  const latest = sessions.find((session) => session.labId === labId) ?? null;
  const blocking =
    sessions.find((session) => session.labId !== labId && ACTIVE_STATUSES.has(session.status)) ?? null;
  const live = latest && ACTIVE_STATUSES.has(latest.status) ? latest : null;
  const ended = latest && !live ? latest : null;
  const pendingVisible = input.pendingId !== null && sessions.some((session) => session._id === input.pendingId);
  const waiting = input.inFlight || (input.pendingId !== null && !pendingVisible);
  const restarting =
    input.available &&
    restart !== null &&
    restart.sessionId === latest?._id &&
    (!restart.stopFailed || latest.stopReason === RESTART_REASON);
  const actionErrorApplies =
    actionError !== null &&
    (actionError.stopOf === undefined ||
      sessions.some(({ _id, status }) => _id === actionError.stopOf && ACTIVE_STATUSES.has(status) && status !== "stopping"));
  const view = {
    ...empty,
    latest,
    live,
    ended,
    blocking,
    actionError: actionErrorApplies ? actionError.message : null,
  };

  if (live) {
    return {
      ...view,
      phase: "live",
      restarting,
      usable: USABLE_STATUSES.has(live.status) && Boolean(live.workspaceUrl),
    };
  }
  if (!input.available) return { ...view, phase: "unavailable" };
  if (waiting) return { ...view, phase: "requesting" };
  const requestError =
    input.requestError && input.requestError.latestId === (latest?._id ?? null) ? input.requestError.message : null;
  // Before the request error, which the blocking session may have caused and which cannot be retried until it stops.
  if (blocking) return { ...view, phase: "blocked" };
  if (requestError) return { ...view, phase: "request-error", requestError };
  if (restarting) return { ...view, phase: "requesting", restarting, shouldRequest: true };
  if (ended) return { ...view, phase: "ended", endedReason: endedReason(ended) };
  if (!input.requested) return { ...view, phase: "requesting", shouldRequest: true };
  return { ...view, phase: "idle" };
}

/**
 * Short message for an error from a Convex mutation or the gateway. Convex
 * wraps server errors as "[CONVEX M(mod:fn)] [Request ID: …] Server Error
 * Uncaught Error: <message>\n    at handler (…)"; keep the <message>.
 */
export function errorMessage(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const match = /Uncaught Error: ([^\n]*)/.exec(text);
  return (match ? match[1] : text).trim() || "Unknown error";
}
