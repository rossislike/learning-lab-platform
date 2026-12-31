import type { PublicSession } from "../../control-plane/domain/types";

export type TimedSession = Pick<
  PublicSession,
  "exerciseStartedAt" | "completedAt" | "cleanupRequestedAt" | "stoppedAt" | "expiresAt"
>;

export type ExerciseTimerReading = {
  /** `stopped`: the session ended before the exercise was completed. */
  state: "running" | "completed" | "stopped";
  elapsedMs: number;
};

/** How long the learner has spent on the exercise in this session; null when it is not timed (yet). */
export function readExerciseTimer(session: TimedSession, now: number): ExerciseTimerReading | null {
  const { exerciseStartedAt, completedAt, expiresAt } = session;
  if (exerciseStartedAt === undefined) return null;
  // A stop is requested before the environment is gone; the learner is done at the request.
  const endedAt = session.cleanupRequestedAt ?? session.stoppedAt;
  // Expiry can be recorded late, but no work is possible after `expiresAt`.
  const end = Math.min(completedAt ?? endedAt ?? now, expiresAt);
  const running = completedAt === undefined && endedAt === undefined && now < expiresAt;
  return {
    state: completedAt !== undefined ? "completed" : running ? "running" : "stopped",
    elapsedMs: Math.max(0, end - exerciseStartedAt),
  };
}
