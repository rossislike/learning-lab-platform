import type { ReactNode } from "react";
import { stripAnsi } from "../lib/text";
import { Markdown } from "./Markdown";
import type { Lab, StepFeedback } from "../lib/useScenarioSession";

type Props = {
  lab: Lab;
  currentStep: number;
  stepCount: number;
  canStart: boolean;
  /** START button label while it cannot be pressed (PREPARING…, SETUP FAILED, …). */
  startLabel: string;
  busy: boolean;
  /** A verify is running (NEXT reads CHECKING…). */
  checking: boolean;
  /** The step pointer can move (there is a live session). */
  navigable: boolean;
  feedback: StepFeedback;
  stepResults: { stepIndex: number; status: string }[];
  onStart: () => void;
  onBack: () => void;
  onNext: () => void;
  /** Starts the exercise over in a new environment; offered on the finish page. */
  onRestart?: () => void;
  /** RESTART can be pressed: no other session is in the way. */
  canRestart: boolean;
  restarting: boolean;
  onRun?: (command: string) => void;
  statusLine?: string | null;
  /** Time spent on the exercise; in the footer, so it stays in view on long steps. */
  timer?: ReactNode;
  /** The learner's past times, shown before starting and after finishing. */
  times?: ReactNode;
  /** Where to go from the finish page. */
  finishLinks?: ReactNode;
};

/** The result sits below the step text, which may be scrolled out of view. */
function showFeedback(element: HTMLDivElement | null) {
  element?.scrollIntoView({ block: "nearest" });
}

export function InstructionPane({
  lab,
  currentStep,
  stepCount,
  canStart,
  startLabel,
  busy,
  checking,
  navigable,
  feedback,
  stepResults,
  onStart,
  onBack,
  onNext,
  onRestart,
  canRestart,
  restarting,
  onRun,
  statusLine,
  timer,
  times,
  finishLinks,
}: Props) {
  const onIntro = currentStep === 0;
  const onFinish = currentStep > stepCount;
  const step = !onIntro && !onFinish ? lab.steps?.[currentStep - 1] : undefined;
  const content = onIntro ? lab.intro ?? "" : onFinish ? lab.finish ?? "" : step?.content ?? "";
  const passed = new Set(stepResults.filter((row) => row.status === "passed").map((row) => row.stepIndex));

  return (
    <aside className="instructions">
      <div className="instructions-scroll" key={currentStep}>
        <header className="instructions-header">
          <h1 className="scenario-title">{lab.title}</h1>
          {step ? <p className="step-subtitle">{step.title}</p> : null}
        </header>
        {stepCount > 0 ? (
          <div className="step-dots" role="img" aria-label={`Step ${Math.min(Math.max(currentStep, 0), stepCount)} of ${stepCount}`}>
            <span className="step-rule" />
            <span className="step-dot-row">
              {Array.from({ length: stepCount }, (_, index) => {
                const number = index + 1;
                const className = [
                  "step-dot",
                  number === currentStep ? "is-current" : "",
                  passed.has(number) || number < currentStep ? "is-done" : "",
                ].join(" ");
                return <span key={number} className={className} title={lab.steps?.[index]?.title} />;
              })}
            </span>
            <span className="step-rule" />
          </div>
        ) : null}
        {onIntro || onFinish ? times : null}
        {onIntro && !lab.intro ? <p className="muted">{lab.summary}</p> : null}
        <Markdown content={content} onRun={onRun} />
        {/* Always mounted: screen readers announce changes inside a live region, not its arrival. */}
        <div role="status">
          {feedback && feedback.stepIndex === currentStep ? (
            <div ref={showFeedback} className={`verify ${feedback.result.passed ? "verify-pass" : "verify-fail"}`}>
              <strong>{feedback.result.passed ? "Check passed" : "Not yet"}</strong>
              {feedback.note ? <p>{feedback.note}</p> : null}
              {feedback.result.output ? <pre>{stripAnsi(feedback.result.output)}</pre> : null}
            </div>
          ) : null}
        </div>
        {onFinish && finishLinks ? <nav className="finish-links" aria-label="What next">{finishLinks}</nav> : null}
      </div>
      <footer className="instructions-footer">
        <div className="instructions-state">
          {timer}
          <span className="muted small" role="status">{statusLine ?? ""}</span>
        </div>
        <div className="instructions-buttons">
          {onIntro ? (
            <button className="button button-primary" onClick={onStart} disabled={!canStart || busy}>
              {startLabel}
            </button>
          ) : (
            <>
              <button className="button" onClick={onBack} disabled={busy || restarting || !navigable}>
                BACK
              </button>
              {!onFinish ? (
                <button className="button button-primary" onClick={onNext} disabled={busy || !canStart}>
                  {checking ? "CHECKING…" : currentStep === stepCount ? "FINISH" : "NEXT"}
                </button>
              ) : onRestart ? (
                <button
                  className="button"
                  onClick={onRestart}
                  disabled={busy || restarting || !canRestart}
                  title="Start from the beginning in a new environment. Your files in this one are deleted; your past times are kept."
                >
                  {restarting ? "RESTARTING…" : "RESTART"}
                </button>
              ) : null}
            </>
          )}
        </div>
      </footer>
    </aside>
  );
}
