// Static contract check between the platform services (dispatcher, gateway) and
// the control-plane HTTP router: every `.mutation("ns:fn", ...)` / `.query("ns:fn", ...)`
// call in dispatcher/gateway must be registered in RUNNER_QUERY_PATHS or
// RUNNER_MUTATION_PATHS and handled in router.ts with runner authorization.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  RUNNER_MUTATION_PATHS,
  RUNNER_QUERY_PATHS,
} from "../../control-plane/adapters/http/router.ts";

const root = new URL("../../", import.meta.url).pathname;
const SERVICE_DIRS = ["runner/dispatcher", "runner/gateway"];
const CALL = /\.(mutation|query)\(\s*"([a-zA-Z0-9_]+):([a-zA-Z0-9_]+)"/g;

async function serviceCalls() {
  const calls = new Map();
  for (const dir of SERVICE_DIRS) {
    for (const file of await readdir(resolve(root, dir))) {
      if (!file.endsWith(".mjs") || file.endsWith(".test.mjs")) continue;
      const source = await readFile(resolve(root, dir, file), "utf8");
      for (const match of source.matchAll(CALL)) {
        const [, kind, ns, fn] = match;
        const key = `${ns}:${fn}`;
        const entry = calls.get(key) ?? { kind, files: new Set() };
        assert.equal(entry.kind, kind, `${key} is called as both ${entry.kind} and ${kind}`);
        entry.files.add(`${dir}/${file}`);
        calls.set(key, entry);
      }
    }
  }
  return calls;
}

test("every RPC path the dispatcher and gateway call is exported by the control-plane router with runnerSecret wiring", async () => {
  const calls = await serviceCalls();
  assert.ok(calls.size >= 10, `expected to find service calls, got ${calls.size}`);
  const routerSource = await readFile(resolve(root, "control-plane/adapters/http/router.ts"), "utf8");

  for (const [key, { kind, files }] of calls) {
    const where = [...files].join(", ");
    const registry = kind === "query" ? RUNNER_QUERY_PATHS : RUNNER_MUTATION_PATHS;
    assert.ok(registry.has(key), `${key} (called from ${where}) is missing from router ${kind} registry`);
    const caseIdx = routerSource.indexOf(`case "${key}":`);
    assert.notEqual(caseIdx, -1, `${key} has no dispatch case in router.ts`);
    const nextCaseIdx = routerSource.indexOf("case \"", caseIdx + 10);
    const block = routerSource.slice(caseIdx, nextCaseIdx === -1 ? routerSource.length : nextCaseIdx);
    assert.match(block, /runnerSecret:/, `${key} (called from ${where}) must forward runnerSecret in router.ts`);
  }
});

test("the contract scanner sees the core runner and gateway calls", async () => {
  const calls = await serviceCalls();
  for (const expected of [
    "runners:heartbeat",
    "runners:acquireLease",
    "sessions:listForDispatcher",
    "workspaceAccess:checkGrant",
    "workspaceAccess:consumeBootstrap",
  ]) {
    assert.ok(calls.has(expected), `${expected} should be found by the scanner`);
  }
});
