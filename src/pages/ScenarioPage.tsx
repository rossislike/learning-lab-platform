import { Link, useParams } from "react-router";
import { api, useControlPlaneQuery, useControlPlaneQueryState } from "../lib/controlPlaneApi";
import { ExerciseTimer } from "../components/ExerciseTimer";
import { ExerciseTimesSummary } from "../components/ExerciseTimesSummary";
import { InstructionPane } from "../components/InstructionPane";
import { WorkspacePane } from "../components/WorkspacePane";
import { env } from "../lib/env";
import { formatCountdown } from "../lib/format";
import { matchScenario, nextScenario } from "../lib/sessionState";
import { deriveShellStatus } from "../lib/shellStatus";
import { stripAnsi } from "../lib/text";
import { useNow } from "../lib/useNow";
import { useScenarioSession } from "../lib/useScenarioSession";
import { useWorkspace } from "../lib/useWorkspace";

/** Route element: a new shell per scenario, so no tab, terminal or step state leaks between scenarios. */
export function ScenarioPage() {
  const { area = "", slug = "" } = useParams();
  return <ScenarioShell key={`${area}/${slug}`} area={area} slug={slug} />;
}

function ScenarioShell({ area, slug }: { area: string; slug: string }) {
  const lab = useControlPlaneQuery(api.labs.getBySlug, { slug });
  const match = matchScenario(lab, area);
  // A scenario opened under the wrong area gets no session requested for it.
  const state = useScenarioSession(match === "found" ? lab : null, env.defaultLearnerLabel);
  const workspace = useWorkspace();
  const now = useNow(15_000);
  const finished = Boolean(lab) && state.currentStep > state.stepCount;
  // Loaded when the intro or finish page opens, so the finish page includes the completion that led to it.
  // Its error is ignored: missing past times must not interrupt an exercise.
  const showsTimes = match === "found" && !state.loading && (state.currentStep === 0 || finished);
  const { value: exerciseTimes } = useControlPlaneQueryState(api.progress.exerciseTimes, showsTimes ? {} : "skip");
  const areaLabs = useControlPlaneQuery(api.labs.listByArea, finished ? { area } : "skip");

  if (match === "unknown") {
    return (
      <section className="notice">
        <h1>Unknown scenario</h1>
        <p><Link to={`/${area}`}>Back</Link></p>
      </section>
    );
  }
  if (!lab || state.loading) return <p className="muted">Loading…</p>;
  if (state.phase === "unavailable") {
    return (
      <section className="notice">
        <h1>{lab.title} is no longer available</h1>
        <p><Link to={`/${area}`}>See the other scenarios in this area</Link></p>
      </section>
    );
  }

  const {
    phase,
    session,
    endedReason,
    agent,
    access,
    blocking,
    blockingLab,
    requestError,
    feedback,
    steps,
    currentStep,
    stepCount,
    busy,
    actionError,
    actions,
  } = state;
  const status = deriveShellStatus({
    phase,
    sessionStatus: session?.status ?? null,
    usable: state.usable,
    access,
    agent,
    restarting: state.restarting,
  });
  const next = nextScenario(areaLabs, slug);

  const countdown = session && session.status !== "stopping" ? formatCountdown(session.expiresAt - now) : null;

  return (
    <div className="shell">
      {phase === "blocked" && blocking ? (
        <div className="banner">
          <span>
            You already have a session running
            {blockingLab ? <> in <Link to={`/${blockingLab.area}/${blockingLab.slug}`}>{blockingLab.title}</Link></> : null}. Stop it to start this scenario.
          </span>
          <button className="button button-small button-danger" disabled={busy !== null} onClick={() => void actions.stop(blocking)}>
            Stop that session
          </button>
        </div>
      ) : null}
      {phase === "request-error" ? (
        <div className="banner banner-error">
          <span>Could not start a session: {requestError}</span>
          <button className="button button-small" onClick={actions.startNew}>Try again</button>
        </div>
      ) : null}
      {phase === "ended" ? (
        <div className="banner banner-error">
          <span>{endedReason}</span>
          <button className="button button-small" onClick={actions.startNew}>Start a new session</button>
        </div>
      ) : null}
      {phase === "idle" ? (
        <div className="banner">
          <span>No session is running for this scenario.</span>
          <button className="button button-small" onClick={actions.startNew}>Start a session</button>
        </div>
      ) : null}
      {phase === "live" && access.state === "failed" ? (
        <div className="banner banner-error">
          <span>Could not connect to the workspace: {access.error ?? "unknown error"}</span>
          <button className="button button-small" onClick={actions.reconnect}>Reconnect</button>
        </div>
      ) : null}
      {phase === "live" && access.state === "granted" && access.previewError ? (
        <div className="banner banner-error">
          <span>{access.previewError}</span>
          <button className="button button-small" onClick={actions.reconnect}>Reconnect</button>
        </div>
      ) : null}
      {status.failure ? (
        <div className="banner banner-error">
          <div>
            <span>{status.failure.message}</span>
            {status.failure.output ? (
              <details>
                <summary>Show the output</summary>
                <pre>{stripAnsi(status.failure.output)}</pre>
              </details>
            ) : null}
          </div>
          <button className="button button-small button-danger" disabled={busy !== null} onClick={() => void actions.stop()}>
            Stop this session
          </button>
        </div>
      ) : null}
      {actionError ? (
        <div className="banner banner-error">
          <span>{actionError}</span>
          <button className="button button-small" onClick={actions.dismissError}>Dismiss</button>
        </div>
      ) : null}
      <div className="shell-panes">
        <InstructionPane
          lab={lab}
          currentStep={currentStep}
          stepCount={stepCount}
          canStart={status.canAct}
          startLabel={status.startLabel}
          busy={busy !== null}
          checking={busy === "verify"}
          navigable={phase === "live"}
          feedback={feedback}
          stepResults={steps?.results ?? []}
          onStart={() => void actions.goTo(1)}
          onBack={() => void actions.back()}
          onNext={() => void actions.next()}
          // A playground has nothing to complete, and an archived scenario could not start again.
          onRestart={stepCount > 0 && lab.status === "active" ? () => void actions.restart() : undefined}
          canRestart={phase !== "blocked"}
          restarting={state.restarting || phase === "requesting"}
          onRun={status.connect ? workspace.run : undefined}
          statusLine={status.canAct ? null : status.text}
          timer={<ExerciseTimer session={session ?? state.endedSession} />}
          times={<ExerciseTimesSummary times={exerciseTimes?.find((times) => times.labId === lab._id)} />}
          finishLinks={
            <>
              {next ? <Link className="button button-primary" to={`/${area}/${next.slug}`}>Next: {next.title}</Link> : null}
              {next && phase === "live" ? (
                <p className="muted small">
                  This session keeps running, so you can still look around. The next scenario asks you to stop it before it starts.
                </p>
              ) : null}
              <Link className="button" to={`/${area}`}>Back to all scenarios</Link>
            </>
          }
        />
        <WorkspacePane
          session={session}
          tabs={lab.tabs ?? ["terminal"]}
          agent={agent}
          connect={status.connect}
          statusText={status.text}
          countdown={countdown}
          onStop={() => void actions.stop()}
          onConnectionLost={actions.accessLost}
          previewProblem={access.state === "granted" ? access.previewError ?? null : null}
          workspace={workspace}
        />
      </div>
    </div>
  );
}
