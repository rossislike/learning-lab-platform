import { readExerciseTimer, type TimedSession } from "../lib/exerciseTimer";
import { formatElapsed } from "../lib/format";
import { useNow } from "../lib/useNow";

const LABELS = { running: "Time", completed: "Completed in", stopped: "Time spent" };

/** Ticks on its own, so the terminal and editor beside it do not re-render every second. */
export function ExerciseTimer({ session }: { session: TimedSession | null }) {
  const now = useNow(1_000);
  const timer = session ? readExerciseTimer(session, now) : null;
  if (!timer) return null;
  return (
    <span className="exercise-timer" role="timer">
      {LABELS[timer.state]} {formatElapsed(timer.elapsedMs)}
    </span>
  );
}
