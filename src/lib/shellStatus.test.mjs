import test from "node:test";
import assert from "node:assert/strict";
import { deriveShellStatus, framePlaceholder } from "./shellStatus.ts";

function agent(overrides = {}) {
  return {
    ready: true,
    phase: "ready",
    failure: null,
    setup: { status: "passed", durationMs: 1 },
    editor: { enabled: true, status: "running", path: "/" },
    preview: { enabled: false, status: "disabled", port: null },
    ...overrides,
  };
}

function status(overrides = {}) {
  return deriveShellStatus({
    phase: "live",
    sessionStatus: "running",
    usable: true,
    access: { state: "granted" },
    agent: agent(),
    restarting: false,
    ...overrides,
  });
}

test("a ready scenario can start", () => {
  assert.deepEqual(status(), { text: "Ready.", canAct: true, connect: true, failure: null, startLabel: "START" });
});

test("START waits for setup, but the terminal connects meanwhile", () => {
  const view = status({ agent: agent({ setup: { status: "running", durationMs: null } }) });
  assert.equal(view.canAct, false);
  assert.equal(view.connect, true);
  assert.equal(view.startLabel, "PREPARING…");
  assert.match(view.text, /Setting up/);
});

test("a failed setup blocks the steps, keeps its output out of the status line, and says what to do", () => {
  const output = "npm error ".repeat(500);
  const view = status({
    agent: agent({ phase: "failed", failure: { component: "setup", output }, setup: { status: "failed", durationMs: 1 } }),
  });
  assert.equal(view.canAct, false);
  assert.equal(view.startLabel, "SETUP FAILED");
  assert.equal(view.text, "Scenario setup failed.");
  assert.match(view.failure.message, /start a new one/);
  assert.equal(view.failure.output, output);
});

test("a crashed preview or editor is reported without blocking the steps", () => {
  for (const component of ["preview", "editor"]) {
    const view = status({ agent: agent({ phase: "failed", failure: { component, output: "boom" } }) });
    assert.equal(view.canAct, true, component);
    assert.equal(view.startLabel, "START");
    assert.match(view.failure.message, new RegExp(`The ${component} stopped working`));
  }
});

test("nothing can start before access is granted, or once the session is stopping", () => {
  const connecting = status({ access: { state: "bootstrapping" }, agent: null });
  assert.equal(connecting.canAct, false);
  assert.equal(connecting.connect, false);
  assert.match(connecting.text, /Connecting/);
  const stopping = status({ sessionStatus: "stopping", usable: false });
  assert.equal(stopping.canAct, false);
  assert.equal(stopping.connect, false);
  assert.equal(stopping.text, "Stopping…");
  assert.equal(status({ sessionStatus: "stopping", usable: false, restarting: true }).text, "Restarting…");
});

test("without a session the line names the reason", () => {
  const without = (phase) => status({ phase, sessionStatus: null, usable: false, access: { state: "none" }, agent: null });
  assert.match(without("requesting").text, /Requesting/);
  assert.equal(without("requesting").startLabel, "PREPARING…");
  assert.match(without("blocked").text, /Another session/);
  assert.match(without("ended").text, /has ended/);
  assert.match(without("request-error").text, /Could not start/);
  assert.equal(without("ended").canAct, false);
});

test("an editor or preview tab with nothing to show says why", () => {
  const failed = { enabled: true, status: "failed", path: "/", port: null };
  assert.equal(framePlaceholder("editor", null), "Starting the editor…");
  assert.equal(framePlaceholder("editor", agent({ editor: failed })), "The editor stopped working.");
  assert.equal(framePlaceholder("preview", agent()), "Starting the preview…");
  assert.equal(framePlaceholder("preview", agent({ preview: failed })), "The preview stopped working.");
  assert.equal(framePlaceholder("preview", agent({ setup: { status: "running" } })), "Installing dependencies…");
  assert.equal(framePlaceholder("preview", agent({ setup: { status: "failed" } })), "Scenario setup failed.");
});
