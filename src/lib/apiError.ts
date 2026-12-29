// Errors of the control-plane API, and which of them are worth retrying.

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * True when the same call may succeed later: the network, throttling and server
 * failures, and 401, which a pending token refresh resolves.
 */
export function isTransientError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status >= 500 || [401, 408, 429].includes(error.status);
}

/** Exponential from `baseMs` up to `maxMs`, half of it random so clients spread out. */
export function backoffMs(
  attempt: number,
  { baseMs = 1_000, maxMs = 30_000, random = Math.random }: { baseMs?: number; maxMs?: number; random?: () => number } = {},
): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 16)) * (0.5 + random() / 2);
}
