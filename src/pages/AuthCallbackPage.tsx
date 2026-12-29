import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useCognitoAuth } from "../lib/cognitoAuthContext";

export function AuthCallbackPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { completeCallback } = useCognitoAuth();
  const [exchangeError, setExchangeError] = useState<string | null>(null);
  const handled = useRef(false);

  const oauthError = params.get("error_description") ?? params.get("error");
  const code = params.get("code");
  const state = params.get("state");
  const syncError = oauthError ?? (!code || !state ? "Missing authorization code or state from Cognito." : null);

  useEffect(() => {
    if (handled.current || syncError || !code || !state) return;
    handled.current = true;

    void completeCallback(code, state)
      .then((returnTo) => navigate(returnTo, { replace: true }))
      .catch((err) => setExchangeError(err instanceof Error ? err.message : String(err)));
  }, [syncError, code, state, completeCallback, navigate]);

  const error = syncError ?? exchangeError;
  if (error) {
    return (
      <section className="notice">
        <h1>Sign-in failed</h1>
        <p>{error}</p>
        <p>
          <Link to="/">Back to home</Link>
        </p>
      </section>
    );
  }

  return <p className="muted">Completing sign-in…</p>;
}
