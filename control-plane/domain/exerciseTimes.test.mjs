import assert from "node:assert/strict";
import test from "node:test";
import { summarizeExerciseTimes } from "./exerciseTimes.ts";

const time = (labId, durationMs) => ({ labId, durationMs });

test("times are summarized per exercise", () => {
  assert.deepEqual(summarizeExerciseTimes([time("a", 100), time("b", 7), time("a", 51), time("a", 50)]), [
    { labId: "a", completions: 3, fastestMs: 50, averageMs: 67 },
    { labId: "b", completions: 1, fastestMs: 7, averageMs: 7 },
  ]);
  assert.deepEqual(summarizeExerciseTimes([]), []);
});
