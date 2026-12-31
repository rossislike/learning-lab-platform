import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "../domain/errors.ts";
import { generateSortableId } from "../domain/ids.ts";
import { canUseWorkspace, isActiveSessionStatus } from "../domain/sessionLifecycle.ts";
import { planStepNavigation, summarizeStepProgress } from "../domain/stepPolicy.ts";
import type { SessionStepRecord } from "../domain/types.ts";
import type { Clock, ControlPlaneRepository, EventPublisher } from "../ports/repository.ts";
import { requireSessionAgent, requireSessionOwner, type AccessConfig, type RequestContext } from "./access.ts";

const MAX_STEP_ATTEMPTS = 3;

export function createStepsService({
  repo,
  clock,
  config,
  publisher,
}: {
  repo: ControlPlaneRepository;
  clock: Clock;
  config: AccessConfig;
  publisher?: EventPublisher;
}) {
  async function publishStepChange(sessionId: string, ownerKey: string | undefined, timestamp: number) {
    if (!publisher || !ownerKey) return;
    await publisher.publish([
      {
        channel: `/default/owner/${ownerKey}/steps`,
        kind: "steps",
        sessionId,
        ownerKey,
        timestamp,
      },
    ]);
  }

  return {
    async listForSession(ctx: RequestContext, args: { sessionId: string }) {
      const { session, steps } = await repo.getSessionAndSteps(args.sessionId);
      const owned = await requireSessionOwner(repo, ctx, config, session);
      const lab = await repo.getLabById(owned.labId);
      return {
        currentStep: owned.currentStep ?? 0,
        totalSteps: lab?.steps?.length ?? 0,
        results: [...steps]
          .sort((a, b) => a.stepIndex - b.stepIndex)
          .map((row) => ({
            stepIndex: row.stepIndex,
            status: row.status,
            output: row.output,
            attempts: row.attempts,
            verifiedAt: row.verifiedAt,
          })),
      };
    },

    async setCurrentStep(ctx: RequestContext, args: { sessionId: string; step: number }): Promise<number> {
      // The write is conditional on the step the move was planned from. When the
      // step (another tab) or the status changed meanwhile, plan again.
      for (let attempt = 1; attempt <= MAX_STEP_ATTEMPTS; attempt += 1) {
        const { session, steps: existingSteps } = await repo.getSessionAndSteps(args.sessionId);
        const owned = await requireSessionOwner(repo, ctx, config, session);
        const timestamp = clock.now();
        if (!canUseWorkspace(owned.status) || owned.expiresAt <= timestamp) {
          throw new ConflictError("The session is not running; steps can no longer change");
        }
        const lab = await repo.getLabById(owned.labId);
        if (!lab) throw new NotFoundError("Scenario not found");
        const labSteps = lab.steps ?? [];
        const plan = planStepNavigation({
          currentStep: owned.currentStep ?? 0,
          requestedStep: args.step,
          steps: labSteps,
          results: existingSteps,
        });
        if (!plan.allowed) throw new ValidationError(plan.reason);

        const progress = summarizeStepProgress(labSteps, existingSteps, plan.step);
        // Playgrounds have nothing to complete, so they are not timed. Nor is an
        // attempt that was begun before the timer existed and went back to the
        // intro: its checks or completion show that this is not its first START.
        const startsExercise =
          labSteps.length > 0 &&
          (owned.currentStep ?? 0) === 0 &&
          plan.step >= 1 &&
          existingSteps.length === 0 &&
          owned.completedAt === undefined;
        const saved = await repo.saveStepNavigation({
          sessionId: owned._id,
          expectedStatus: owned.status,
          expectedStep: owned.currentStep,
          currentStep: plan.step,
          timestamp,
          startsExercise,
          progressPatch: {
            completedSteps: progress.completedSteps,
            totalSteps: progress.totalSteps,
            complete: progress.complete,
            updatedAt: timestamp,
          },
          ...(progress.complete && owned.sessionOwnerKey
            ? { completion: { ownerKey: owned.sessionOwnerKey, labId: owned.labId, completedAt: timestamp } }
            : {}),
          // The first completion stops the timer; finishing again after BACK does not count.
          ...(progress.complete &&
          owned.sessionOwnerKey &&
          owned.exerciseStartedAt !== undefined &&
          owned.completedAt === undefined
            ? {
                exerciseTime: {
                  ownerKey: owned.sessionOwnerKey,
                  labId: owned.labId,
                  sessionId: owned._id,
                  durationMs: timestamp - owned.exerciseStartedAt,
                  completedAt: timestamp,
                },
              }
            : {}),
        });
        if (!saved) continue;
        await publishStepChange(owned._id, owned.sessionOwnerKey, timestamp);
        return plan.step;
      }
      throw new ConflictError("The step is changing in another tab; try again");
    },

    async recordStepResult(args: {
      sessionToken: string;
      sessionId: string;
      stepIndex: number;
      passed: boolean;
      output?: string;
      idempotencyKey?: string;
    }) {
      // The write is conditional on what was read. When another result or a
      // session transition got in between, decide again from the new state, so a
      // pass is never overwritten and nothing is recorded after cleanup.
      for (let attempt = 1; attempt <= MAX_STEP_ATTEMPTS; attempt += 1) {
        const { session, steps: existingSteps } = await repo.getSessionAndSteps(args.sessionId);
        if (!session) throw new UnauthorizedError("Session agent authorization failed");
        const timestamp = clock.now();
        requireSessionAgent(session, args.sessionToken, timestamp);
        if (!isActiveSessionStatus(session.status)) {
          throw new ConflictError(`Session is ${session.status}; steps can no longer change`);
        }

        const lab = await repo.getLabById(session.labId);
        const labSteps = lab?.steps ?? [];
        if (!Number.isInteger(args.stepIndex) || args.stepIndex < 1 || args.stepIndex > labSteps.length) {
          throw new ValidationError(`stepIndex must be between 1 and ${labSteps.length}`);
        }

        const existing = existingSteps.find((row) => row.stepIndex === args.stepIndex);
        if (args.idempotencyKey && existing?.lastIdempotencyKey === args.idempotencyKey) {
          return summarizeStepProgress(labSteps, existingSteps, session.currentStep ?? 0);
        }

        const status: "passed" | "failed" = args.passed ? "passed" : "failed";
        const output = args.output?.slice(0, 16_000);
        const keepsPass = existing?.status === "passed" && !args.passed;

        const nextStep: SessionStepRecord = {
          sessionId: session._id,
          ...(session.ownerSubject ? { ownerSubject: session.ownerSubject } : {}),
          stepIndex: args.stepIndex,
          status: keepsPass ? "passed" : status,
          ...(keepsPass
            ? existing?.output !== undefined
              ? { output: existing.output }
              : {}
            : output !== undefined
              ? { output }
              : {}),
          attempts: (existing?.attempts ?? 0) + 1,
          ...(args.passed
            ? { verifiedAt: timestamp }
            : existing?.verifiedAt !== undefined
              ? { verifiedAt: existing.verifiedAt }
              : {}),
          ...(args.idempotencyKey ? { lastIdempotencyKey: args.idempotencyKey } : {}),
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
        };

        const updatedSteps = [
          ...existingSteps.filter((row) => row.stepIndex !== args.stepIndex),
          nextStep,
        ];
        const progress = summarizeStepProgress(labSteps, updatedSteps, session.currentStep ?? 0);

        const saved = await repo.saveStepResult({
          sessionId: session._id,
          expectedStatus: session.status,
          expectedTokenHash: session.agentTokenHash!,
          expectedAttempts: existing?.attempts,
          step: nextStep,
          event: {
            _id: generateSortableId(timestamp),
            sessionId: session._id,
            level: args.passed ? "info" : "warn",
            message: `Step ${args.stepIndex} ${status}`,
            createdAt: timestamp,
          },
          progressPatch: {
            completedSteps: progress.completedSteps,
            totalSteps: progress.totalSteps,
            complete: progress.complete,
            updatedAt: timestamp,
          },
          ...(progress.complete && session.sessionOwnerKey
            ? { completion: { ownerKey: session.sessionOwnerKey, labId: session.labId, completedAt: timestamp } }
            : {}),
        });
        if (!saved) continue;
        await publishStepChange(session._id, session.sessionOwnerKey, timestamp);
        return progress;
      }
      throw new ConflictError("The step result conflicts with concurrent updates; check again");
    },
  };
}
