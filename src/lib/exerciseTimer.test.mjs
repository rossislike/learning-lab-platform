import test from "node:test";
import assert from "node:assert/strict";
import { readExerciseTimer } from "./exerciseTimer.ts";
import { formatElapsed } from "./format.ts";

const session = (extra = {}) => ({ expiresAt: 100_000, ...extra });

test("the timer is off until START is pressed", () => {
  assert.equal(readExerciseTimer(session(), 5_000), null);
});

test("the timer runs from START, and never below zero on a slow browser clock", () => {
  const started = session({ exerciseStartedAt: 10_000 });
  assert.deepEqual(readExerciseTimer(started, 15_000), { state: "running", elapsedMs: 5_000 });
  assert.deepEqual(readExerciseTimer(started, 9_000), { state: "running", elapsedMs: 0 });
});

test("completing freezes the time, also once the session is stopped later", () => {
  const completed = session({ exerciseStartedAt: 10_000, completedAt: 30_000 });
  assert.deepEqual(readExerciseTimer(completed, 90_000), { state: "completed", elapsedMs: 20_000 });
  const stopped = { ...completed, cleanupRequestedAt: 50_000, stoppedAt: 55_000 };
  assert.deepEqual(readExerciseTimer(stopped, 90_000), { state: "completed", elapsedMs: 20_000 });
});

test("an unfinished attempt keeps the time until it ended", () => {
  const ended = (extra) => readExerciseTimer(session({ exerciseStartedAt: 10_000, ...extra }), 500_000);
  assert.deepEqual(ended({ cleanupRequestedAt: 40_000 }), { state: "stopped", elapsedMs: 30_000 });
  assert.deepEqual(ended({ cleanupRequestedAt: 40_000, stoppedAt: 60_000 }), { state: "stopped", elapsedMs: 30_000 });
  assert.deepEqual(ended({ stoppedAt: 20_000 }), { state: "stopped", elapsedMs: 10_000 });
  // Expired late by the sweep, and not marked expired yet.
  assert.deepEqual(ended({ stoppedAt: 400_000 }), { state: "stopped", elapsedMs: 90_000 });
  assert.deepEqual(ended({}), { state: "stopped", elapsedMs: 90_000 });
});

test("formatElapsed reads like a stopwatch", () => {
  assert.equal(formatElapsed(0), "0:00");
  assert.equal(formatElapsed(247_900), "4:07");
  assert.equal(formatElapsed(3_847_000), "1:04:07");
});
