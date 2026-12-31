import { useState } from "react";
import type { PublicSession } from "../../control-plane/domain/types";
import { api, useControlPlaneMutation, useControlPlaneQuery } from "../lib/controlPlaneApi";
import { readExerciseTimer } from "../lib/exerciseTimer";
import { ACTIVE_STATUSES, formatElapsed } from "../lib/format";
import { useNow } from "../lib/useNow";

export function AdminPage() {
  const viewer = useControlPlaneQuery(api.users.viewer, {});
  if (viewer === undefined) return <p className="muted">Loading…</p>;
  if (!viewer.operator) {
    return (
      <section className="notice">
        <h1>Operators only</h1>
        <p>
          This page administers the deployment. Grant the role from the CLI:{" "}
          <code>npm run operator:grant -- --email you@example.com</code>{" "}
          (pass <code>--subject &lt;cognito-sub&gt;</code> instead of <code>--email</code> if several
          accounts share it — see <code>docs/user-accounts.md</code>).
        </p>
      </section>
    );
  }
  return <AdminDashboard />;
}

function AdminDashboard() {
  const sessions = useControlPlaneQuery(api.sessions.listAll, {});
  const labs = useControlPlaneQuery(api.labs.list, {});
  const heartbeat = useControlPlaneQuery(api.runners.latest, { runner: "kubernetes" });
  const seed = useControlPlaneMutation(api.labs.seedScenarios);
  const stop = useControlPlaneMutation(api.sessions.stop);
  const [message, setMessage] = useState<string | null>(null);
  const now = useNow(5_000);

  const labTitle = new Map((labs ?? []).map((lab) => [String(lab._id), lab.title]));
  const heartbeatAge = heartbeat ? Math.max(0, now - heartbeat.lastSeenAt) : null;
  const dispatcherHealthy = heartbeatAge !== null && heartbeatAge < 30_000;

  return (
    <section className="admin">
      <header className="admin-header">
        <h1>Admin</h1>
        <div className="admin-actions">
          <button
            className="button"
            onClick={async () => {
              setMessage(null);
              try {
                const ids = await seed({});
                setMessage(`Seeded ${ids.length} scenarios.`);
              } catch (error) {
                setMessage(error instanceof Error ? error.message : String(error));
              }
            }}
          >
            Seed scenarios
          </button>
        </div>
      </header>
      {message ? <p className="muted">{message}</p> : null}

      <h2>Dispatcher</h2>
      <p className={dispatcherHealthy ? "status-ok" : "status-bad"}>
        {heartbeat
          ? `${dispatcherHealthy ? "Healthy" : "Stale"} — ${heartbeat.runnerId}, last seen ${Math.round((heartbeatAge ?? 0) / 1000)} s ago`
          : "No dispatcher heartbeat yet. Run npm run cluster:up."}
      </p>

      <h2>Sessions</h2>
      {sessions === undefined ? (
        <p className="muted">Loading…</p>
      ) : sessions.length === 0 ? (
        <p className="muted">No sessions.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Scenario</th>
              <th>Learner</th>
              <th>Status</th>
              <th>Step</th>
              <th>Time spent</th>
              <th>Pod</th>
              <th>Expires</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((session) => (
              <tr key={session._id}>
                <td>{labTitle.get(String(session.labId)) ?? session.labId}</td>
                <td>{session.learnerLabel}</td>
                <td><span className={`pill pill-${session.status}`}>{session.status}</span></td>
                <td>{session.currentStep ?? 0}</td>
                <td><TimeSpent session={session} now={now} /></td>
                <td className="mono">{session.podName ?? "—"}</td>
                <td>{new Date(session.expiresAt).toLocaleTimeString()}</td>
                <td>
                  {ACTIVE_STATUSES.has(session.status) && session.status !== "stopping" ? (
                    <button className="button button-small" onClick={() => void stop({ sessionId: session._id })}>Stop</button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function TimeSpent({ session, now }: { session: PublicSession; now: number }) {
  const timer = readExerciseTimer(session, now);
  if (!timer) return <>—</>;
  return <>{formatElapsed(timer.elapsedMs)}{timer.state === "completed" ? " (completed)" : ""}</>;
}
