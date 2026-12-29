// Amazon Cognito User Pools OAuth 2.0 Authorization Code + PKCE client.
// Tokens remain strictly in memory (never localStorage or parent-domain cookies,
// preserving ADR 0004 isolation from same-site pv-* learner preview origins).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CognitoAuthContext, type CognitoAuthState, type CognitoUser } from "./cognitoAuthContext";
import {
  refreshUntilSettled,
  requestTokens,
  revokeRefreshToken,
  settleWithin,
  type TokenBundle,
} from "./cognitoTokens";
import { env } from "./env";
import { workspaceEndpoints } from "./workspaceEndpoints";

const PKCE_VERIFIER_KEY = "llp.cognito.pkce_verifier";
const PKCE_STATE_KEY = "llp.cognito.pkce_state";
const RETURN_TO_KEY = "llp.cognito.return_to";
/** Tells this app's other tabs that the learner signed out. Never carries a token. */
const AUTH_CHANNEL = "llp-cognito-auth";
const SIGNED_OUT = "signed-out";
const REFRESH_LEAD_MS = 45_000;
/** Sign-out goes on after this, whether or not the revocations were confirmed. */
const SIGN_OUT_TIMEOUT_MS = 3_000;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generatePkce(): Promise<{ verifier: string; challenge: string; state: string }> {
  const verifierBytes = new Uint8Array(32);
  const stateBytes = new Uint8Array(16);
  crypto.getRandomValues(verifierBytes);
  crypto.getRandomValues(stateBytes);
  const verifier = base64UrlEncode(verifierBytes);
  const state = base64UrlEncode(stateBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge, state };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const [, payload] = token.split(".");
    if (!payload) return null;
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((payload.length + 3) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function userFromTokens(tokens: TokenBundle | null): CognitoUser | null {
  if (!tokens) return null;
  const access = decodeJwtPayload(tokens.accessToken);
  const id = tokens.idToken ? decodeJwtPayload(tokens.idToken) : null;
  const sub = typeof access?.sub === "string" ? access.sub : typeof id?.sub === "string" ? id.sub : null;
  if (!sub) return null;
  const groups = Array.isArray(access?.["cognito:groups"])
    ? (access["cognito:groups"] as unknown[]).filter((g): g is string => typeof g === "string")
    : [];
  return {
    id: sub,
    name:
      (typeof id?.name === "string" && id.name) ||
      (typeof id?.given_name === "string" && id.given_name) ||
      undefined,
    email: typeof id?.email === "string" ? id.email : undefined,
    groups,
  };
}

function redirectUri(): string {
  return env.cognitoRedirectUri ?? `${window.location.origin}/auth/callback`;
}

export function CognitoAuthProvider({ children }: { children: ReactNode }) {
  const [tokens, setTokens] = useState<TokenBundle | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const refreshTokenRef = useRef<string | undefined>(undefined);
  const refreshRef = useRef<AbortController | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);

  const applyTokens = useCallback((next: TokenBundle | null) => {
    refreshTokenRef.current = next?.refreshToken;
    setTokens(next);
  }, []);

  // Silent token refresh shortly before the access token expires.
  useEffect(() => {
    const { cognitoDomain, cognitoClientId } = env;
    if (!tokens?.refreshToken || !cognitoDomain || !cognitoClientId) return;
    const { refreshToken } = tokens;
    const refresh = new AbortController();
    refreshRef.current = refresh;
    const timer = setTimeout(() => {
      const params = { grant_type: "refresh_token", client_id: cognitoClientId, refresh_token: refreshToken };
      void refreshUntilSettled(() => requestTokens(cognitoDomain, params), refresh.signal)
        .then((next) => {
          if (next) applyTokens({ ...next, refreshToken: next.refreshToken ?? refreshToken });
        })
        .catch(() => {
          applyTokens(null);
          setAuthError("Your session expired. Sign in again.");
        });
    }, Math.max(5_000, tokens.expiresAt - Date.now() - REFRESH_LEAD_MS));
    return () => {
      clearTimeout(timer);
      refresh.abort();
    };
  }, [tokens, applyTokens]);

  /** Ends the sign-in of this tab: its tokens, and the workspace cookies, which outlive them. */
  const endSession = useCallback(async () => {
    const refreshToken = refreshTokenRef.current;
    // Before anything else: a refresh in flight must not sign the learner in again.
    refreshRef.current?.abort();
    applyTokens(null);
    setAuthError(null);
    await settleWithin(SIGN_OUT_TIMEOUT_MS, [
      ...(refreshToken && env.cognitoDomain && env.cognitoClientId
        ? [revokeRefreshToken(env.cognitoDomain, env.cognitoClientId, refreshToken)]
        : []),
      workspaceEndpoints.setOwner(null),
    ]);
  }, [applyTokens]);

  useEffect(() => {
    void workspaceEndpoints.resume();
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(AUTH_CHANNEL);
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data === SIGNED_OUT) void endSession();
    };
    return () => {
      channelRef.current = null;
      channel.close();
    };
  }, [endSession]);

  const signIn = useCallback(async (returnTo?: string) => {
    if (!env.cognitoDomain || !env.cognitoClientId) return;
    setAuthError(null);
    const { verifier, challenge, state } = await generatePkce();
    sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier);
    sessionStorage.setItem(PKCE_STATE_KEY, state);
    sessionStorage.setItem(RETURN_TO_KEY, returnTo ?? `${window.location.pathname}${window.location.search}`);

    const authorize = new URL(`${env.cognitoDomain}/oauth2/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", env.cognitoClientId);
    authorize.searchParams.set("redirect_uri", redirectUri());
    authorize.searchParams.set("scope", "openid email profile");
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("state", state);
    window.location.assign(authorize.toString());
  }, []);

  const completeCallback = useCallback(
    async (code: string, state: string): Promise<string> => {
      const expectedState = sessionStorage.getItem(PKCE_STATE_KEY);
      const verifier = sessionStorage.getItem(PKCE_VERIFIER_KEY);
      const returnTo = sessionStorage.getItem(RETURN_TO_KEY) || "/";
      sessionStorage.removeItem(PKCE_STATE_KEY);
      sessionStorage.removeItem(PKCE_VERIFIER_KEY);
      sessionStorage.removeItem(RETURN_TO_KEY);

      if (!expectedState || state !== expectedState || !verifier) {
        throw new Error("Sign-in state mismatch. Please try signing in again.");
      }
      if (!env.cognitoDomain || !env.cognitoClientId) throw new Error("Cognito domain and client ID are required");

      const bundle = await requestTokens(env.cognitoDomain, {
        grant_type: "authorization_code",
        client_id: env.cognitoClientId,
        code,
        redirect_uri: redirectUri(),
        code_verifier: verifier,
      });
      applyTokens(bundle);
      setAuthError(null);
      return returnTo.startsWith("/") ? returnTo : "/";
    },
    [applyTokens],
  );

  const signOut = useCallback(async () => {
    channelRef.current?.postMessage(SIGNED_OUT);
    await endSession();
    if (env.cognitoDomain && env.cognitoClientId) {
      const logout = new URL(`${env.cognitoDomain}/logout`);
      logout.searchParams.set("client_id", env.cognitoClientId);
      logout.searchParams.set("logout_uri", window.location.origin);
      window.location.assign(logout.toString());
    }
  }, [endSession]);

  const user = useMemo(() => userFromTokens(tokens), [tokens]);

  const value = useMemo<CognitoAuthState>(
    () => ({
      isLoaded: true,
      isSignedIn: Boolean(tokens?.accessToken && user),
      user,
      accessToken: tokens?.accessToken ?? null,
      idToken: tokens?.idToken ?? null,
      authError,
      signIn,
      signOut,
      completeCallback,
    }),
    [tokens, user, authError, signIn, signOut, completeCallback],
  );

  return <CognitoAuthContext.Provider value={value}>{children}</CognitoAuthContext.Provider>;
}
