import type { ExerciseTimes } from "../../control-plane/domain/exerciseTimes";
import { formatElapsed } from "../lib/format";

/** The learner's own times for one exercise; nothing until they completed it once. */
export function ExerciseTimesSummary({ times }: { times: ExerciseTimes | undefined }) {
  if (!times) return null;
  return (
    <dl className="exercise-times">
      <div><dt>Your fastest</dt><dd>{formatElapsed(times.fastestMs)}</dd></div>
      <div><dt>Your average</dt><dd>{formatElapsed(times.averageMs)}</dd></div>
      <div><dt>Completed</dt><dd>{times.completions === 1 ? "once" : `${times.completions} times`}</dd></div>
    </dl>
  );
}
