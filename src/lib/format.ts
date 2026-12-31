export function formatCountdown(ms: number) {
  if (ms <= 0) return "0m";
  const totalMinutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes.toString().padStart(2, "0")}m` : `${minutes}m`;
}

/** A stopwatch reading: `4:07`, or `1:04:07` from an hour on. */
export function formatElapsed(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return hours > 0 ? `${hours}:${minutes.toString().padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function difficultyLabel(level?: string | number) {
  if (typeof level === "string") return level;
  return level === 3 ? "hard" : level === 2 ? "medium" : "easy";
}

export { ACTIVE_STATUSES, USABLE_STATUSES } from "./sessionState.ts";

