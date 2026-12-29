import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, backoffMs, isTransientError } from "./apiError.ts";

test("refusals are final; network, throttling, server and expired-token failures are not", () => {
  for (const status of [400, 403, 404, 409]) assert.equal(isTransientError(new ApiError("x", status)), false, String(status));
  for (const status of [401, 408, 429, 500, 503]) assert.equal(isTransientError(new ApiError("x", status)), true, String(status));
  assert.equal(isTransientError(new TypeError("Failed to fetch")), true);
});

test("backoff doubles up to its limit and is at least half of it", () => {
  assert.deepEqual([0, 1, 2, 10, 5000].map((attempt) => backoffMs(attempt, { random: () => 1 })), [1_000, 2_000, 4_000, 30_000, 30_000]);
  assert.equal(backoffMs(0, { random: () => 0 }), 500);
});
