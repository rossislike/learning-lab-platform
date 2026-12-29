// Reports step results to the control plane over its HTTP API using the
// session-bound agent token (never the runner secret). `recordStepResult`
// resolves — never rejects — with { reported, value | error }, so the verify
// response can say whether the control plane has the result. Transport
// failures, 429 and 5xx are retried with backoff and a per-attempt timeout
// under a total deadline; application errors (`status: "error"`, other 4xx)
// are not. Every attempt carries the same idempotency key, so a retry after a
// lost response is not counted as another attempt by the learner.

import { randomUUID } from "node:crypto"

const MAX_ATTEMPTS = 3
const ATTEMPT_TIMEOUT_MS = 8000
const TOTAL_TIMEOUT_MS = 15_000
const BACKOFF_BASE_MS = 500

/** Half fixed, half random, so agents that failed together do not retry together. */
const backoffMs = (attempt) => BACKOFF_BASE_MS * 2 ** (attempt - 1) * (0.5 + Math.random() / 2)

export function createReporter({
  convexUrl,
  sessionId,
  sessionToken,
  logger = console,
  fetchImpl = globalThis.fetch,
  attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
  totalTimeoutMs = TOTAL_TIMEOUT_MS,
}) {
  if (!convexUrl || !sessionId || !sessionToken) {
    logger.info?.("[reporter] CONVEX_URL/SESSION_ID/SESSION_TOKEN not set; results stay local")
    return { enabled: false, recordStepResult: async () => ({ reported: false }) }
  }
  const endpoint = new URL("/api/mutation", convexUrl).toString()

  async function mutation(path, args) {
    const deadline = Date.now() + totalTimeoutMs
    let lastError
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      // A ref'd timer rather than AbortSignal.timeout(), whose timer is unref'd
      // and so cannot fire when nothing else keeps the event loop alive.
      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new Error(`timed out after ${attemptTimeoutMs} ms`)),
        Math.min(attemptTimeoutMs, remaining),
      )
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path, args, format: "json" }),
          signal: controller.signal,
        })
        const body = await response.json().catch(() => ({}))
        if (response.ok && body.status === "success") return body.value
        lastError = new Error(body.errorMessage ?? `HTTP ${response.status}`)
        // The status first: a throttled or failed call also has an error body.
        const transient = response.status === 429 || response.status >= 500
        if (!transient && (body.status === "error" || response.status >= 400)) break
      } catch (error) {
        lastError = controller.signal.aborted ? controller.signal.reason : error
      } finally {
        clearTimeout(timer)
      }
      if (attempt < MAX_ATTEMPTS) {
        const pause = Math.min(backoffMs(attempt), Math.max(deadline - Date.now(), 0))
        await new Promise((resolve) => setTimeout(resolve, pause))
      }
    }
    throw lastError ?? new Error("reporting deadline exceeded")
  }

  return {
    enabled: true,
    async recordStepResult({ stepIndex, passed, output }) {
      try {
        const value = await mutation("steps:recordStepResult", {
          sessionId,
          sessionToken,
          stepIndex,
          passed,
          output,
          idempotencyKey: randomUUID(),
        })
        return { reported: true, value }
      } catch (error) {
        logger.error?.(`[reporter] recordStepResult failed: ${error.message}`)
        return { reported: false, error: error.message }
      }
    },
  }
}
