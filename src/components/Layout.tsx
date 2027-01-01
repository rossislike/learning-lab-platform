import { Suspense, useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router";
import { useCognitoAuth } from "../lib/cognitoAuthContext";
import { api, useControlPlaneMutation, useControlPlaneQueryState } from "../lib/controlPlaneApi";
import { authConfigured, env } from "../lib/env";
import { workspaceEndpoints } from "../lib/workspaceEndpoints";
import { ErrorBoundary } from "./ErrorBoundary";
import { ThemeToggle } from "./ThemeToggle";

function AccountControls() {
  const syncCurrent = useControlPlaneMutation(api.users.syncCurrent);
  const { isSignedIn, user, signIn, signOut } = useCognitoAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const userId = user?.id ?? null;

  useEffect(() => {
    // Only a sign-in: tokens live in memory, so every page load starts without a
    // user, and that must not revoke the workspaces open in other tabs. Signing
    // out revokes them in CognitoAuthProvider.
    if (userId) void workspaceEndpoints.setOwner(userId);
  }, [userId]);

  useEffect(() => {
    if (isSignedIn && userId) void syncCurrent({}).catch(() => undefined);
  }, [isSignedIn, userId, syncCurrent]);

  if (isSignedIn && user) {
    const label = user.name || user.email || `Learner ${user.id.slice(-6)}`;
    return (
      <div className="account-menu">
        <button
          className="nav-link nav-button"
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          aria-expanded={menuOpen}
        >
          {label}
        </button>
        {menuOpen ? (
          <button
            className="nav-link nav-button"
            type="button"
            onClick={() => {
              setMenuOpen(false);
              void signOut();
            }}
          >
            Sign out
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <button className="nav-link nav-button" type="button" onClick={() => void signIn()}>
      Sign in
    </button>
  );
}

/**
 * Gate routed pages (except /auth/callback) on a Cognito sign-in when auth is configured.
 */
function SignedInOutlet() {
  const { pathname } = useLocation();
  const { isLoaded, isSignedIn, authError, signIn } = useCognitoAuth();
  if (pathname === "/auth/callback") return <Outlet />;
  if (!isLoaded) return <p className="muted">Loading…</p>;
  if (!isSignedIn) {
    return (
      <section className="notice">
        <h1>Sign in to start a scenario</h1>
        <p>Sessions belong to the signed-in learner; sign in to browse and launch scenarios.</p>
        {authError ? <p className="muted">{authError}</p> : null}
        <button className="button button-primary" type="button" onClick={() => void signIn()}>
          Sign in with Cognito
        </button>
      </section>
    );
  }
  return <Outlet />;
}

/** Operators only: the role comes from the control plane (users.viewer), never from the client. */
function AdminLink() {
  const { isSignedIn } = useCognitoAuth();
  // Outside the page's ErrorBoundary: without an answer there is just no link.
  const { value: viewer } = useControlPlaneQueryState(api.users.viewer, authConfigured && !isSignedIn ? "skip" : {});
  if (!viewer?.operator) return null;
  return <NavLink to="/admin" className="nav-link">Admin</NavLink>;
}

export function Layout() {
  const { pathname } = useLocation();
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand" aria-label="Learning Lab home">
          <span className="brand-mark">LEARNING</span>
          <span className="brand-mark">LAB</span>
        </Link>
        <nav className="topnav">
          <NavLink to="/" end className="nav-link">Areas</NavLink>
          <AdminLink />
          <ThemeToggle />
          {authConfigured ? <AccountControls /> : <span className="nav-muted">{env.defaultLearnerLabel}</span>}
        </nav>
      </header>
      <main className="page">
        <ErrorBoundary key={pathname}>
          <Suspense fallback={<p className="muted">Loading…</p>}>
            {authConfigured ? <SignedInOutlet /> : <Outlet />}
          </Suspense>
        </ErrorBoundary>
      </main>
    </div>
  );
}
