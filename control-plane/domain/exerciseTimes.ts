import type { ExerciseTimeRecord } from "./types.ts";

/** One learner's times for one exercise, over the attempts they completed. */
export type ExerciseTimes = {
  labId: string;
  completions: number;
  fastestMs: number;
  averageMs: number;
};

export function summarizeExerciseTimes(times: Pick<ExerciseTimeRecord, "labId" | "durationMs">[]): ExerciseTimes[] {
  const durationsByLab = new Map<string, number[]>();
  for (const { labId, durationMs } of times) {
    const durations = durationsByLab.get(labId) ?? [];
    durations.push(durationMs);
    durationsByLab.set(labId, durations);
  }
  return [...durationsByLab].map(([labId, durations]) => ({
    labId,
    completions: durations.length,
    fastestMs: durations.reduce((fastest, ms) => Math.min(fastest, ms)),
    averageMs: Math.round(durations.reduce((total, ms) => total + ms) / durations.length),
  }));
}
