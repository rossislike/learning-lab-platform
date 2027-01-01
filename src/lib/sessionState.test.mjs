import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveSessionView,
  endedReason,
  errorMessage,
  matchScenario,
  nextScenario,
  RESTART_REASON,
} from "./sessionState.ts";

const LAB = "lab-a";
const OTHER = "lab-b";

function session(id, labId, status, extra = {}) {
  return { _id: id, labId, status, ...extra };
}

function view(sessions, overrides = {}) {
  return deriveSessionView({
    sessions,
    labId: LAB,
    available: true,
    requested: false,
    inFlight: false,
    pendingId: null,
    requestError: null,
    restart: null,
    actionError: null,
    ...overrides,
  });
}

test("loading until sessions and the scenario are known", () => {
  assert.equal(view(undefined).phase, "loading");
  assert.equal(view([], { labId: null }).phase, "loading");
  assert.equal(view(undefined).shouldRequest, false);
});

test("first open with no session for this scenario requests one", () => {
  const result = view([session("s0", OTHER, "stopped")]);
  assert.equal(result.phase, "requesting");
  assert.equal(result.shouldRequest, true);
});

test("never requests twice in one open", () => {
  const result = view([], { requested: true });
  assert.equal(result.shouldRequest, false);
  assert.equal(result.phase, "idle");
});

test("a request in flight, or whose session has not appeared yet, reads as requesting", () => {
  assert.equal(view([], { requested: true, inFlight: true }).phase, "requesting");
  const old = session("s1", LAB, "stopped");
  const pending = view([old], { requested: true, pendingId: "s2" });
  assert.equal(pending.phase, "requesting");
  assert.equal(pending.shouldRequest, false);
  const arrived = view([session("s2", LAB, "requested"), old], { requested: true, pendingId: "s2" });
  assert.equal(arrived.phase, "live");
  assert.equal(arrived.live._id, "s2");
});

test("the newest session for this scenario wins whatever its status", () => {
  const sessions = [session("new", LAB, "running", { workspaceUrl: "http://ws" }), session("old", LAB, "stopped")];
  const result = view(sessions);
  assert.equal(result.phase, "live");
  assert.equal(result.latest._id, "new");
  assert.equal(result.usable, true);
  assert.equal(result.shouldRequest, false);
});

test("usable only once running with a workspace URL", () => {
  assert.equal(view([session("s", LAB, "starting")]).usable, false);
  assert.equal(view([session("s", LAB, "running")]).usable, false);
  assert.equal(view([session("s", LAB, "stopping", { workspaceUrl: "http://ws" })]).usable, false);
  assert.equal(view([session("s", LAB, "passed", { workspaceUrl: "http://ws" })]).usable, true);
});

for (const status of ["stopped", "errored", "expired"]) {
  test(`a ${status} session shows the ended state and is not re-requested`, () => {
    const result = view([session("s", LAB, status, { stopReason: "why" })]);
    assert.equal(result.phase, "ended");
    assert.equal(result.ended._id, "s");
    assert.equal(result.live, null);
    assert.equal(result.shouldRequest, false);
    assert.match(result.endedReason, /why/);
  });
}

test("after Stop the page does not request again (stopping → stopped)", () => {
  const stopping = view([session("s", LAB, "stopping")], { requested: true, pendingId: "s" });
  assert.equal(stopping.phase, "live");
  const stopped = view([session("s", LAB, "stopped")], { requested: true, pendingId: "s" });
  assert.equal(stopped.phase, "ended");
  assert.equal(stopped.shouldRequest, false);
});

test("an active session elsewhere blocks, and the request follows once it is stopped", () => {
  const blocked = view([session("x", OTHER, "running")]);
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.blocking._id, "x");
  assert.equal(blocked.shouldRequest, false);
  const freed = view([session("x", OTHER, "stopped")]);
  assert.equal(freed.shouldRequest, true);
});

test("a request error applies until a newer session appears", () => {
  const error = { message: "Session limit reached", latestId: null };
  const failed = view([], { requested: true, requestError: error });
  assert.equal(failed.phase, "request-error");
  assert.equal(failed.requestError, "Session limit reached");
  const later = view([session("s", LAB, "running")], { requested: true, requestError: error });
  assert.equal(later.phase, "live");
  assert.equal(later.requestError, null);
  const endedLater = view([session("s", LAB, "stopped")], { requested: true, requestError: error });
  assert.equal(endedLater.phase, "ended");
});

const restartOf = (sessionId, stopFailed = false) => ({ requested: true, restart: { sessionId, stopFailed } });

test("a restart requests a new session once the old one has ended, and only once", () => {
  const restart = restartOf("s1");
  const stopping = view([session("s1", LAB, "stopping")], restart);
  assert.equal(stopping.phase, "live");
  assert.equal(stopping.restarting, true);
  assert.equal(stopping.shouldRequest, false);
  const old = session("s1", LAB, "stopped");
  const ended = view([old], restart);
  assert.equal(ended.phase, "requesting");
  assert.equal(ended.restarting, true);
  assert.equal(ended.shouldRequest, true);
  assert.equal(view([old], { ...restart, inFlight: true }).shouldRequest, false);
});

test("a restart follows a session that expired before the stop reached it", () => {
  assert.equal(view([session("s1", LAB, "expired")], restartOf("s1")).shouldRequest, true);
});

test("a restart is over once a newer session appears, whoever started it", () => {
  const old = session("s1", LAB, "stopped");
  for (const status of ["requested", "running", "stopping", "stopped"]) {
    const fresh = view([session("s2", LAB, status), old], restartOf("s1"));
    assert.equal(fresh.latest._id, "s2");
    assert.equal(fresh.restarting, false, status);
    assert.equal(fresh.shouldRequest, false, status);
  }
});

test("a restart waits for another scenario's session and resumes once that has ended", () => {
  const old = session("s1", LAB, "stopped");
  const blocked = view([session("x", OTHER, "running"), old], restartOf("s1"));
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.restarting, false);
  assert.equal(blocked.shouldRequest, false);
  assert.equal(view([session("x", OTHER, "stopped"), old], restartOf("s1")).shouldRequest, true);
});

test("a scenario that left the catalog does not restart", () => {
  const unavailable = { ...restartOf("s1"), available: false };
  assert.equal(view([session("s1", LAB, "stopping")], unavailable).restarting, false);
  assert.equal(view([session("s1", LAB, "stopped")], unavailable).shouldRequest, false);
});

test("a restart whose stop call failed goes on only if the server did stop the session for it", () => {
  const failed = restartOf("s1", true);
  assert.equal(view([session("s1", LAB, "running")], failed).restarting, false);
  const expiredLater = view([session("s1", LAB, "expired", { stopReason: "Session TTL expired" })], failed);
  assert.equal(expiredLater.phase, "ended");
  assert.equal(expiredLater.shouldRequest, false);
  const stopReason = RESTART_REASON;
  assert.equal(view([session("s1", LAB, "stopping", { stopReason })], failed).restarting, true);
  assert.equal(view([session("s1", LAB, "stopped", { stopReason })], failed).shouldRequest, true);
});

test("a failed stop is reported only while that session keeps running", () => {
  const failed = { actionError: { message: "Could not stop", stopOf: "s1" } };
  assert.equal(view([session("s1", LAB, "running")], failed).actionError, "Could not stop");
  assert.equal(view([session("s1", OTHER, "running")], failed).actionError, "Could not stop");
  assert.equal(view([session("s1", LAB, "stopping")], failed).actionError, null);
  assert.equal(view([session("s2", LAB, "running"), session("s1", LAB, "stopped")], failed).actionError, null);
  assert.equal(view([session("s1", LAB, "stopping")], { actionError: { message: "Step 1 setup" } }).actionError, "Step 1 setup");
});

test("a failed restart shows its error and does not retry by itself", () => {
  const result = view([session("s1", LAB, "stopped")], {
    ...restartOf("s1"),
    requestError: { message: "Session limit reached", latestId: "s1" },
  });
  assert.equal(result.phase, "request-error");
  assert.equal(result.restarting, false);
  assert.equal(result.shouldRequest, false);
});

test("a blocking session outranks a request error, so it can be stopped from here", () => {
  const error = { requested: true, requestError: { message: "You already have an active session", latestId: "s1" } };
  const old = session("s1", LAB, "stopped");
  assert.equal(view([session("x", OTHER, "running"), old], error).phase, "blocked");
  assert.equal(view([session("x", OTHER, "stopped"), old], error).phase, "request-error");
});

test("a live session outranks a blocking one and a stale error", () => {
  const result = view([session("s", LAB, "running"), session("x", OTHER, "running")], {
    requestError: { message: "boom", latestId: "s" },
  });
  assert.equal(result.phase, "live");
});

test("endedReason wording", () => {
  assert.equal(endedReason({ status: "expired", stopReason: "Session TTL expired" }), "This session expired: Session TTL expired");
  assert.equal(endedReason({ status: "errored", lastCheckSummary: "pod failed" }), "This session failed: pod failed");
  assert.equal(endedReason({ status: "stopped" }), "This session was stopped.");
});

test("errorMessage keeps the message of a Convex server error", () => {
  const convex = new Error(
    "[CONVEX M(sessions:request)] [Request ID: abc] Server Error\nUncaught Error: Session limit reached (3 active sessions)\n    at handler (../convex/sessions.ts:1:1)"
  );
  assert.equal(errorMessage(convex), "Session limit reached (3 active sessions)");
  assert.equal(errorMessage(new Error("plain")), "plain");
  assert.equal(errorMessage("text"), "text");
});

test("an address names a scenario only in its own area", () => {
  assert.equal(matchScenario(undefined, "git"), "loading");
  assert.equal(matchScenario(null, "git"), "unknown");
  assert.equal(matchScenario({ area: "linux" }, "git"), "unknown");
  assert.equal(matchScenario({ area: "git" }, "git"), "found");
});

test("an archived scenario never requests a session, but one still running stays usable", () => {
  const gone = view([], { available: false });
  assert.equal(gone.phase, "unavailable");
  assert.equal(gone.shouldRequest, false);
  assert.equal(view([session("s1", LAB, "stopped")], { available: false }).phase, "unavailable");
  assert.equal(view([session("s1", LAB, "running")], { available: false }).phase, "live");
});

test("the next scenario follows catalog order and skips playgrounds", () => {
  const labs = [
    { slug: "one", steps: [1] },
    { slug: "playground", steps: [] },
    { slug: "two", steps: [1] },
  ];
  assert.equal(nextScenario(labs, "one").slug, "two");
  assert.equal(nextScenario(labs, "two"), null);
  assert.equal(nextScenario(labs, "missing"), null);
  assert.equal(nextScenario(undefined, "one"), null);
});
