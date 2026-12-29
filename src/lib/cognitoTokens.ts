// Cognito token endpoint calls (OAuth 2.0), without React or browser storage so
// `node --test` can load them (src/lib/cognitoTokens.test.mjs).

import { backoffMs } from "./apiError.ts";

const REQUEST_TIMEOUT_MS = 10_000;

export type TokenBundle = {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  expiresAt: number;
};

export class TokenError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "TokenError";
    this.status = status;
    this.code = code;
  }
}

/** True when Cognito refused the refresh token itself; anything else may pass. */
export function isSessionEnded(error: unknown): boolean {
  return error instanceof TokenError && (error.code === "invalid_grant" || error.status === 400 || error.status === 401);
}

type Fetch = typeof globalThis.fetch;

export async function requestTokens(
  domain: string,
  params: Record<string, string>,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<TokenBundle> {
  const response = await fetchImpl(`${domain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || !body.access_token) {
    throw new TokenError(
      body.error_description ?? body.error ?? `Cognito token error (${response.status})`,
      response.status,
      body.error,
    );
  }
  return {
    accessToken: body.access_token,
    idToken: body.id_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + Math.max(60, Number(body.expires_in ?? 300)) * 1000,
  };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Repeats `refresh` until it works, or throws once the session is over. Offline
 * or throttled is not signed out: the refresh token stays valid for days.
 * Resolves to null when `signal` aborted meanwhile (the learner signed out).
 */
export async function refreshUntilSettled(
  refresh: () => Promise<TokenBundle>,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<TokenBundle | null> {
  for (let attempt = 0; !signal.aborted; attempt += 1) {
    try {
      const tokens = await refresh();
      return signal.aborted ? null : tokens;
    } catch (error) {
      if (signal.aborted) return null;
      if (isSessionEnded(error)) throw error;
      await sleep(backoffMs(attempt));
    }
  }
  return null;
}

/** Best effort: ends the refresh token and every access token issued from it. */
export async function revokeRefreshToken(
  domain: string,
  clientId: string,
  refreshToken: string,
  fetchImpl: Fetch = globalThis.fetch,
): Promise<void> {
  try {
    await fetchImpl(`${domain}/oauth2/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken, client_id: clientId }).toString(),
      keepalive: true,
    });
  } catch {
    // Offline: the token was only ever in this page's memory, which is going away.
  }
}

/** Resolves when every task has settled, or after `ms`, whichever comes first. */
export async function settleWithin(ms: number, tasks: Promise<unknown>[], sleep = wait): Promise<void> {
  await Promise.race([Promise.allSettled(tasks), sleep(ms)]);
}
