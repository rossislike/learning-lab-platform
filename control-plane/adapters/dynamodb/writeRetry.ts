// Bounded retry for DynamoDB writes that lost a race with another transaction.
//
// The AWS SDK retries throttling and 5xx on its own, but neither
// `TransactionCanceledException` (a transaction lost to another writer) nor
// `TransactionConflictException` (a single-item write hit an item held by an
// in-flight transaction). Both are transient: every session request and every
// session end touch the same quota counter, so ordinary load produces them.

export const MAX_WRITE_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 50;

const RETRYABLE_REASON_CODES = new Set([
  "TransactionConflict",
  "ProvisionedThroughputExceeded",
  "ThrottlingError",
  "ThrottlingException",
]);

const RETRYABLE_ERROR_NAMES = new Set([
  "TransactionConflictException",
  "TransactionInProgressException",
  "ProvisionedThroughputExceededException",
  "ThrottlingException",
  "RequestLimitExceeded",
]);

export type CancellationReason = { Code?: string; Message?: string };

/** Per-item reasons of a cancelled transaction, or null for any other error. */
export function cancellationReasons(error: unknown): CancellationReason[] | null {
  const err = error as { name?: string; CancellationReasons?: CancellationReason[] };
  if (err?.name !== "TransactionCanceledException") return null;
  return Array.isArray(err.CancellationReasons) ? err.CancellationReasons : [];
}

export function isRetryableWriteError(error: unknown): boolean {
  const reasons = cancellationReasons(error);
  if (reasons === null) return RETRYABLE_ERROR_NAMES.has((error as { name?: string })?.name ?? "");
  // A failed condition is a definitive answer, whatever else went wrong.
  if (reasons.some((reason) => reason.Code === "ConditionalCheckFailed")) return false;
  return reasons.some((reason) => RETRYABLE_REASON_CODES.has(reason.Code ?? ""));
}

export type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `attempt` up to MAX_WRITE_ATTEMPTS times with exponential backoff + jitter. */
export async function withWriteRetry<T>(attempt: () => Promise<T>, sleep: Sleep = defaultSleep): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (tries >= MAX_WRITE_ATTEMPTS || !isRetryableWriteError(error)) throw error;
      const ceiling = BASE_BACKOFF_MS * 2 ** (tries - 1);
      await sleep(ceiling / 2 + Math.random() * ceiling);
    }
  }
}
