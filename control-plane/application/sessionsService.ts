import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "../domain/errors.ts";
import { isAllowedPodIp, ROUTE_ID_PATTERN } from "../domain/accessPolicy.ts";
import { generateHexSecret, generateSortableId } from "../domain/ids.ts";
import { assertScenarioArtifactApproval, configuredHostedEnvironment } from "../domain/scenarioArtifactPolicy.ts";
import { resolveScenarioSessionSnapshot } from "../domain/scenarioSessionPolicy.ts";
import {
  canBeginStartup,
  canExpire,
  canMarkCleaned,
  canPublishStartup,
  canRequestStop,
  canUpdateRunnerMetadata,
  isActiveSessionStatus,
  selectExpiredSessions,
} from "../domain/sessionLifecycle.ts";
import {
  toPublicSession,
  toPublicSessionEvent,
  type DomainChangeEvent,
  type LabRecord,
  type PublicSession,
  type PublicSessionEvent,
  type RouteRecord,
  type SessionRecord,
} from "../domain/types.ts";
import type { Clock, ControlPlaneRepository, EventPublisher } from "../ports/repository.ts";
import {
  hashAgentToken,
  learnerOwnerKey,
  requireOperator,
  requireRunnerAuth,
  requireSessionOwner,
  resolveDisplayName,
  type AccessConfig,
  type RequestContext,
} from "./access.ts";

const DEFAULT_TTL_SECONDS = 60 * 60;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 8 * 60 * 60;
const DISPATCHER_LEASE = "dispatcher";
const AGENT_TOKEN_GRACE_MS = 60 * 60 * 1000;
const MAX_STOP_ATTEMPTS = 3;

export type SessionsConfig = AccessConfig & {
  maxActiveSessions: number;
};

function buildRoute(
  session: SessionRecord,
  overrides: Partial<RouteRecord> & { updatedAt: number },
): RouteRecord | undefined {
  const routeId = overrides.routeId ?? session.routeId;
  if (!routeId) return undefined;
  return {
    routeId,
    sessionId: session._id,
    status: overrides.status ?? session.status,
    podIp: overrides.podIp !== undefined ? overrides.podIp : session.podIp,
    agentPort: overrides.agentPort !== undefined ? overrides.agentPort : session.agentPort,
    previewPort: overrides.previewPort !== undefined ? overrides.previewPort : session.previewPort,
    expiresAt: overrides.expiresAt ?? session.expiresAt,
    updatedAt: overrides.updatedAt,
  };
}

export function createSessionsService({
  repo,
  clock,
  config,
  publisher,
}: {
  repo: ControlPlaneRepository;
  clock: Clock;
  config: SessionsConfig;
  publisher?: EventPublisher;
}) {
  async function publishSessionChange(session: Pick<SessionRecord, "_id" | "sessionOwnerKey">, timestamp: number) {
    if (!publisher) return;
    const events: DomainChangeEvent[] = [
      {
        channel: "/default/operators/sessions",
        kind: "sessions",
        sessionId: session._id,
        timestamp,
      },
    ];
    if (session.sessionOwnerKey) {
      events.push({
        channel: `/default/owner/${session.sessionOwnerKey}/sessions`,
        kind: "sessions",
        sessionId: session._id,
        ownerKey: session.sessionOwnerKey,
        timestamp,
      });
    }
    await publisher.publish(events);
  }

  async function expireSession(session: SessionRecord, reason: string, timestamp: number): Promise<boolean> {
    if (!canExpire(session.status)) return false;
    const ownerKey = session.sessionOwnerKey;
    const transitioned = await repo.transitionSession({
      sessionId: session._id,
      expectedStatus: session.status,
      patch: {
        status: "expired",
        stoppedAt: session.stoppedAt ?? timestamp,
        stopReason: reason,
        updatedAt: timestamp,
      },
      clearFields: ["agentTokenHash", "agentTokenExpiresAt"],
      ...(isActiveSessionStatus(session.status) && ownerKey ? { releaseActiveSlot: { ownerKey } } : {}),
      routeUpdate: buildRoute(session, { status: "expired", updatedAt: timestamp }),
      progressPatch: { status: "expired", summary: reason, updatedAt: timestamp },
      event: {
        _id: generateSortableId(timestamp),
        sessionId: session._id,
        level: "warn",
        message: reason,
        createdAt: timestamp,
      },
    });
    if (!transitioned) return false;
    await repo.revokeAllActiveGrantsForSession(session._id, "expired", timestamp);
    await publishSessionChange(session, timestamp);
    return true;
  }

  return {
    async list(ctx: RequestContext): Promise<PublicSession[]> {
      const ownerKey = learnerOwnerKey(ctx, config);
      const sessions =
        ownerKey === null
          ? await repo.listAllSessions(100)
          : await repo.listSessionsByOwner(ownerKey, 100);
      return sessions
        .filter((session) => !session.removedFromListAt)
        .slice(0, 50)
        .map(toPublicSession);
    },

    async listAll(ctx: RequestContext): Promise<PublicSession[]> {
      await requireOperator(repo, ctx, config);
      const sessions = await repo.listAllSessions(200);
      return sessions.filter((session) => !session.removedFromListAt).map(toPublicSession);
    },

    async getWithEvents(
      ctx: RequestContext,
      args: { sessionId: string },
    ): Promise<{ session: PublicSession; events: PublicSessionEvent[] }> {
      const { session, events } = await repo.getSessionWithEvents(args.sessionId, 50);
      const owned = await requireSessionOwner(repo, ctx, config, session, { allowOperator: true });
      return { session: toPublicSession(owned), events: events.map(toPublicSessionEvent) };
    },

    async listForDispatcher(ctx: RequestContext, args: { runnerSecret?: string }) {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const timestamp = clock.now();
      // The work queue (GSI2) is eventually consistent, so it only says which
      // sessions to look at; what to do with them is decided on strong reads.
      const candidates = (
        await Promise.all([repo.listActiveSessions(), repo.listUncleanedTerminalSessions(100)])
      ).flat();
      const candidateIds = [...new Set(candidates.map((session) => session._id))];
      const sessions = (await Promise.all(candidateIds.map((id) => repo.getSession(id)))).filter(
        (session) => session !== null,
      );
      const active = sessions.filter((session) => isActiveSessionStatus(session.status));

      const startableSessions = (["requested", "starting"] as const).flatMap((status) =>
        active.filter((session) => session.status === status && session.expiresAt >= timestamp),
      );

      const expired = selectExpiredSessions(active, timestamp).slice(0, 100);

      const cleanup = sessions
        .filter((session) => canMarkCleaned(session.status) && session.cleanedAt === undefined)
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, 100);

      const labCache = new Map<string, Promise<LabRecord | null>>();
      const getLab = (labId: string) => {
        let promise = labCache.get(labId);
        if (!promise) {
          promise = repo.getLabById(labId);
          labCache.set(labId, promise);
        }
        return promise;
      };

      const startable = await Promise.all(
        startableSessions.map(async (session) => ({
          session,
          lab: await getLab(session.labId),
        })),
      );

      return {
        startable,
        expired,
        cleanup,
        active: active.map((session) => ({
          sessionId: session._id,
          status: session.status,
          podName: session.podName ?? null,
        })),
      };
    },

    async request(
      ctx: RequestContext,
      args: {
        labId: string;
        learnerLabel: string;
        runner?: "kubernetes";
        ttlSeconds?: number;
      },
    ): Promise<string> {
      const timestamp = clock.now();
      const authenticatedOwnerKey = learnerOwnerKey(ctx, config);
      const ownerSubject = ctx.identity?.subject;
      const learnerLabel = ctx.identity
        ? await resolveDisplayName(repo, ctx.identity)
        : String(args.learnerLabel ?? "").trim();

      if (!learnerLabel) throw new ValidationError("Learner label is required");
      if (!ownerSubject && !config.allowUnauthenticatedLocalMode) {
        throw new UnauthorizedError("Sessions require an authenticated owner subject");
      }

      const lab = await repo.getLabById(args.labId);
      if (!lab || lab.status !== "active") {
        throw new NotFoundError("Scenario is not available");
      }
      if (lab.manifestVersion !== 2 || !lab.sourceDir) {
        throw new ValidationError("Scenario must be re-imported (manifest v2 with sourceDir)");
      }

      const requestedTtl = args.ttlSeconds ?? lab.ttlSeconds ?? DEFAULT_TTL_SECONDS;
      const ttlSeconds = Math.min(
        MAX_TTL_SECONDS,
        Math.max(MIN_TTL_SECONDS, Number.isFinite(requestedTtl) ? requestedTtl : DEFAULT_TTL_SECONDS),
      );

      const hostedScenario = await resolveScenarioSessionSnapshot({
        labId: args.labId,
        configuredEnvironment: () => configuredHostedEnvironment(config.hostedEnvironment),
        validateApproval: assertScenarioArtifactApproval,
        loadLab: async () => lab,
        loadApproval: async (environment) => {
          const approvals = await repo.listActiveApprovals(args.labId, environment);
          if (approvals.length > 1) {
            throw new ConflictError("Multiple active scenario artifact approvals exist");
          }
          return approvals[0] ?? null;
        },
      });

      const sessionOwnerKey = authenticatedOwnerKey ?? `local:${learnerLabel.toLocaleLowerCase()}`;
      const sessionId = generateSortableId(timestamp);

      const session: SessionRecord = {
        _id: sessionId,
        labId: args.labId,
        learnerLabel,
        ...(ownerSubject ? { ownerSubject } : {}),
        sessionOwnerKey,
        status: "requested",
        runner: "kubernetes",
        ...(hostedScenario ? { hostedScenario } : {}),
        currentStep: 0,
        ttlSeconds,
        createdAt: timestamp,
        updatedAt: timestamp,
        expiresAt: timestamp + ttlSeconds * 1000,
      };

      const admission = await repo.requestSessionAtomic({
        session,
        progress: {
          sessionId,
          labId: args.labId,
          learnerLabel,
          ...(ownerSubject ? { ownerSubject } : {}),
          sessionOwnerKey,
          status: "requested",
          completedSteps: 0,
          totalSteps: lab.steps?.length ?? 0,
          startedAt: timestamp,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        event: {
          _id: generateSortableId(timestamp),
          sessionId,
          level: "info",
          message: "Session requested",
          createdAt: timestamp,
        },
        maxActiveSessions: config.maxActiveSessions,
      });

      if (!admission.ok) {
        if (admission.reason === "owner-active") {
          throw new ConflictError(
            "A session is already active for this learner. Stop or expire it before starting another.",
          );
        }
        throw new ConflictError(`Session limit reached (${config.maxActiveSessions} active sessions)`);
      }

      await publishSessionChange(session, timestamp);
      return sessionId;
    },

    async markStarting(ctx: RequestContext, args: { runnerSecret?: string; sessionId: string }): Promise<boolean> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const timestamp = clock.now();
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      if (!canBeginStartup(session.status)) return false;

      const updated = await repo.transitionSession({
        sessionId: session._id,
        expectedStatus: session.status,
        patch: {
          status: "starting",
          startingAt: timestamp,
          updatedAt: timestamp,
        },
        routeUpdate: buildRoute(session, { status: "starting", updatedAt: timestamp }),
        progressPatch: { status: "starting", updatedAt: timestamp },
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "info",
          message: "Session runner is starting",
          createdAt: timestamp,
        },
      });
      if (updated) await publishSessionChange(session, timestamp);
      return updated;
    },

    async issueAgentToken(
      ctx: RequestContext,
      args: { runnerSecret?: string; sessionId: string; leaseHolder?: string },
    ): Promise<{ token: string; expiresAt: number }> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      if (session.status !== "starting") {
        throw new ConflictError(`Cannot issue an agent token for a ${session.status} session`);
      }
      if (args.leaseHolder !== undefined) {
        const lease = await repo.getLease(DISPATCHER_LEASE);
        if (lease?.holder !== args.leaseHolder) {
          throw new ConflictError("Cannot issue an agent token without the dispatcher lease");
        }
      }
      const token = generateHexSecret();
      const timestamp = clock.now();
      const expiresAt = session.expiresAt + AGENT_TOKEN_GRACE_MS;
      const updated = await repo.transitionSession({
        sessionId: session._id,
        expectedStatus: "starting",
        // Checked again in the same transaction: the lease can move after the read above.
        ...(args.leaseHolder !== undefined
          ? { requiredLease: { name: DISPATCHER_LEASE, holder: args.leaseHolder } }
          : {}),
        patch: {
          agentTokenHash: hashAgentToken(token),
          agentTokenExpiresAt: expiresAt,
          updatedAt: timestamp,
        },
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "info",
          message: "Session agent token issued",
          createdAt: timestamp,
        },
      });
      if (!updated) {
        throw new ConflictError("Session state or the dispatcher lease changed before the agent token could be issued");
      }
      return { token, expiresAt };
    },

    async updateRunnerMetadata(
      ctx: RequestContext,
      args: {
        runnerSecret?: string;
        sessionId: string;
        workspaceUrl?: string;
        previewUrl?: string;
        terminalUrl?: string;
        editorProvider?: string;
        editorContainerName?: string;
        editorPort?: number;
        previewPort?: number;
        toolsPort?: number;
        workspacePath?: string;
        runnerResourceId?: string;
        routeId?: string;
        podName?: string;
        podIp?: string;
        agentPort?: number;
      },
    ): Promise<boolean> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      if (!canUpdateRunnerMetadata(session.status)) return false;
      if (args.routeId !== undefined && !ROUTE_ID_PATTERN.test(args.routeId)) {
        throw new ValidationError("Invalid routeId");
      }
      if (args.routeId !== undefined && session.routeId !== undefined && session.routeId !== args.routeId) {
        throw new ValidationError("routeId cannot change once set");
      }
      if (args.podIp !== undefined && !isAllowedPodIp(args.podIp)) {
        throw new ValidationError("Invalid podIp");
      }

      const timestamp = clock.now();
      const { sessionId: _sessionId, runnerSecret: _runnerSecret, ...metadata } = args;
      void _sessionId;
      void _runnerSecret;
      const definedPatch: Partial<SessionRecord> = { updatedAt: timestamp };
      for (const [key, value] of Object.entries(metadata)) {
        if (value !== undefined) {
          (definedPatch as Record<string, unknown>)[key] = value;
        }
      }

      const routeUpdate = buildRoute(session, {
        ...(args.routeId !== undefined ? { routeId: args.routeId } : {}),
        ...(args.podIp !== undefined ? { podIp: args.podIp } : {}),
        ...(args.agentPort !== undefined ? { agentPort: args.agentPort } : {}),
        ...(args.previewPort !== undefined ? { previewPort: args.previewPort } : {}),
        updatedAt: timestamp,
      });

      const updated = await repo.updateSessionMetadata({
        sessionId: session._id,
        expectedStatus: session.status,
        patch: definedPatch,
        routeUpdate,
      });
      if (updated) await publishSessionChange(session, timestamp);
      return updated;
    },

    async markRunning(
      ctx: RequestContext,
      args: {
        runnerSecret?: string;
        sessionId: string;
        workspaceUrl?: string;
        previewUrl?: string;
        terminalUrl?: string;
      },
    ): Promise<boolean> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const timestamp = clock.now();
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      if (!canPublishStartup(session.status)) return false;

      const updated = await repo.transitionSession({
        sessionId: session._id,
        expectedStatus: session.status,
        patch: {
          status: "running",
          ...(args.workspaceUrl !== undefined ? { workspaceUrl: args.workspaceUrl } : {}),
          ...(args.previewUrl !== undefined ? { previewUrl: args.previewUrl } : {}),
          ...(args.terminalUrl !== undefined ? { terminalUrl: args.terminalUrl } : {}),
          startedAt: timestamp,
          startupDurationMs: timestamp - session.createdAt,
          updatedAt: timestamp,
        },
        routeUpdate: buildRoute(session, { status: "running", updatedAt: timestamp }),
        progressPatch: { status: "running", updatedAt: timestamp },
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "info",
          message: "Session runner is available",
          createdAt: timestamp,
        },
      });
      if (updated) await publishSessionChange(session, timestamp);
      return updated;
    },

    async markErrored(
      ctx: RequestContext,
      args: { runnerSecret?: string; sessionId: string; message: string; raw?: unknown },
    ): Promise<boolean> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const timestamp = clock.now();
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      if (["stopping", "stopped", "expired", "errored"].includes(session.status)) return false;

      const updated = await repo.transitionSession({
        sessionId: session._id,
        expectedStatus: session.status,
        patch: {
          status: "errored",
          stoppedAt: session.stoppedAt ?? timestamp,
          lastCheckSummary: args.message,
          updatedAt: timestamp,
        },
        ...(isActiveSessionStatus(session.status) && session.sessionOwnerKey
          ? { releaseActiveSlot: { ownerKey: session.sessionOwnerKey } }
          : {}),
        routeUpdate: buildRoute(session, { status: "errored", updatedAt: timestamp }),
        progressPatch: { status: "errored", summary: args.message, updatedAt: timestamp },
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "error",
          message: args.message,
          ...(args.raw !== undefined ? { metadata: args.raw } : {}),
          createdAt: timestamp,
        },
      });
      if (!updated) return false;
      await repo.revokeAllActiveGrantsForSession(session._id, "errored", timestamp);
      await publishSessionChange(session, timestamp);
      return true;
    },

    async stop(ctx: RequestContext, args: { sessionId: string; reason?: string }): Promise<void> {
      // The dispatcher moves the session along (requested, starting, running)
      // meanwhile; a stop must win over that, not be dropped.
      for (let attempt = 1; attempt <= MAX_STOP_ATTEMPTS; attempt += 1) {
        const session = await requireSessionOwner(repo, ctx, config, await repo.getSession(args.sessionId), {
          allowOperator: true,
        });
        if (!canRequestStop(session.status) || session.status === "stopping") return;
        const timestamp = clock.now();
        const reason = args.reason ?? "Stopped by operator";
        const updated = await repo.transitionSession({
          sessionId: session._id,
          expectedStatus: session.status,
          patch: {
            status: "stopping",
            stopReason: reason,
            cleanupRequestedAt: session.cleanupRequestedAt ?? timestamp,
            cleanupSummary: "Stop requested; waiting for session runner cleanup.",
            updatedAt: timestamp,
          },
          routeUpdate: buildRoute(session, { status: "stopping", updatedAt: timestamp }),
          progressPatch: {
            status: "stopping",
            summary: "Stop requested; waiting for session runner cleanup.",
            updatedAt: timestamp,
          },
          event: {
            _id: generateSortableId(timestamp),
            sessionId: session._id,
            level: "info",
            message: reason,
            createdAt: timestamp,
          },
        });
        if (updated) {
          await repo.revokeAllActiveGrantsForSession(session._id, "stopping", timestamp);
          await publishSessionChange(session, timestamp);
          return;
        }
      }
      throw new ConflictError("The session is changing state; try stopping it again");
    },

    async markExpired(
      ctx: RequestContext,
      args: { runnerSecret?: string; sessionId: string; reason?: string },
    ): Promise<boolean> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      return await expireSession(session, args.reason ?? "Session TTL expired", clock.now());
    },

    async markCleaned(
      ctx: RequestContext,
      args: { runnerSecret?: string; sessionId: string; summary: string; raw?: unknown },
    ): Promise<void> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const timestamp = clock.now();
      const session = await repo.getSession(args.sessionId);
      if (!session) throw new NotFoundError("Session not found");
      if (session.cleanedAt !== undefined) return;
      if (!canMarkCleaned(session.status)) {
        throw new ValidationError("Only stopping, stopped, expired, or errored sessions can be cleaned up");
      }
      const cleanupStartedAt = session.cleanupRequestedAt ?? session.stoppedAt;
      const transitioningFromStopping = session.status === "stopping";

      const updated = await repo.transitionSession({
        sessionId: session._id,
        expectedStatus: session.status,
        patch: {
          ...(transitioningFromStopping
            ? { status: "stopped" as const, stoppedAt: session.stoppedAt ?? timestamp }
            : {}),
          cleanedAt: timestamp,
          cleanupSummary: args.summary,
          ...(typeof cleanupStartedAt === "number" ? { cleanupDurationMs: timestamp - cleanupStartedAt } : {}),
          updatedAt: timestamp,
        },
        clearFields: ["agentTokenHash", "agentTokenExpiresAt"],
        ...(transitioningFromStopping && session.sessionOwnerKey
          ? { releaseActiveSlot: { ownerKey: session.sessionOwnerKey } }
          : {}),
        removeFromWorkQueue: true,
        ...(transitioningFromStopping
          ? {
              routeUpdate: buildRoute(session, { status: "stopped", updatedAt: timestamp }),
              progressPatch: { status: "stopped", summary: args.summary, updatedAt: timestamp },
            }
          : {}),
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "info",
          message: args.summary,
          ...(args.raw !== undefined ? { metadata: args.raw } : {}),
          createdAt: timestamp,
        },
      });
      if (updated) await publishSessionChange(session, timestamp);
    },

    /** Scheduled safety net (EventBridge Scheduler every 5 minutes). */
    async sweep(args: {
      graceMs?: number;
      startupTimeoutMs?: number;
      staleHeartbeatMs?: number;
    } = {}): Promise<{ expired: number; stuck: number; stopped: number; failed: number; dispatcherStale: boolean }> {
      const timestamp = clock.now();
      const graceMs = args.graceMs ?? 2 * 60 * 1000;
      const startupTimeoutMs = args.startupTimeoutMs ?? 15 * 60 * 1000;
      const staleHeartbeatMs = args.staleHeartbeatMs ?? 2 * 60 * 1000;

      const activeCandidates = await repo.listActiveSessions();
      const overdue = selectExpiredSessions(activeCandidates, timestamp - graceMs).slice(0, 100);
      let failed = 0;
      /**
       * Runs `transition` on the authoritative row of each candidate and counts
       * the ones it changed. One broken session must not keep the others from
       * being swept, so its error is logged and counted instead of thrown.
       */
      const sweepEach = async (
        candidates: SessionRecord[],
        transition: (fresh: SessionRecord) => Promise<boolean>,
      ): Promise<number> => {
        let changed = 0;
        for (const { _id } of candidates) {
          try {
            const fresh = await repo.getSession(_id);
            if (fresh && (await transition(fresh))) changed += 1;
          } catch (error) {
            failed += 1;
            console.error("[control-plane] sweep failed for one session", { sessionId: _id, error });
          }
        }
        return changed;
      };

      const expired = await sweepEach(overdue, (fresh) =>
        expireSession(fresh, "Session TTL expired (swept: the dispatcher did not expire it in time)", timestamp),
      );

      const heartbeats = await repo.listRunnerHeartbeats("kubernetes");
      const lastSeenAt = Math.max(0, ...heartbeats.map((hb) => hb.lastSeenAt));
      const dispatcherStale = timestamp - lastSeenAt > staleHeartbeatMs;
      let stuck = 0;
      let stopped = 0;

      if (dispatcherStale) {
        const stuckCandidates = activeCandidates
          .filter((s) => s.status === "requested" || s.status === "starting")
          .sort((a, b) => a.createdAt - b.createdAt)
          .slice(0, 100);

        stuck = await sweepEach(stuckCandidates, async (fresh) => {
          if (fresh.status !== "requested" && fresh.status !== "starting") return false;
          if (timestamp - (fresh.startingAt ?? fresh.updatedAt) < startupTimeoutMs) return false;
          const message =
            lastSeenAt > 0
              ? `Session did not start: no dispatcher heartbeat for ${Math.round((timestamp - lastSeenAt) / 60000)} min`
              : "Session did not start: no dispatcher has ever reported a heartbeat";
          const updated = await repo.transitionSession({
            sessionId: fresh._id,
            expectedStatus: fresh.status,
            patch: {
              status: "errored",
              stoppedAt: fresh.stoppedAt ?? timestamp,
              lastCheckSummary: message,
              updatedAt: timestamp,
            },
            ...(fresh.sessionOwnerKey ? { releaseActiveSlot: { ownerKey: fresh.sessionOwnerKey } } : {}),
            routeUpdate: buildRoute(fresh, { status: "errored", updatedAt: timestamp }),
            progressPatch: { status: "errored", summary: message, updatedAt: timestamp },
            event: {
              _id: generateSortableId(timestamp),
              sessionId: fresh._id,
              level: "error",
              message,
              createdAt: timestamp,
            },
          });
          if (updated) {
            await repo.revokeAllActiveGrantsForSession(fresh._id, "errored", timestamp);
            await publishSessionChange(fresh, timestamp);
          }
          return updated;
        });

        const stoppingCandidates = activeCandidates
          .filter((s) => s.status === "stopping")
          .slice(0, 100);

        stopped = await sweepEach(stoppingCandidates, async (fresh) => {
          if (fresh.status !== "stopping") return false;
          if (timestamp - (fresh.cleanupRequestedAt ?? fresh.updatedAt) < staleHeartbeatMs) return false;
          const message = "Stopped; the environment will be removed once the dispatcher is back.";
          const updated = await repo.transitionSession({
            sessionId: fresh._id,
            expectedStatus: "stopping",
            patch: {
              status: "stopped",
              stoppedAt: fresh.stoppedAt ?? timestamp,
              cleanupSummary: message,
              updatedAt: timestamp,
            },
            ...(fresh.sessionOwnerKey ? { releaseActiveSlot: { ownerKey: fresh.sessionOwnerKey } } : {}),
            // Keep in GSI2 CLEANUP queue (cleanedAt stays unset) so returning dispatcher deletes pod.
            routeUpdate: buildRoute(fresh, { status: "stopped", updatedAt: timestamp }),
            progressPatch: { status: "stopped", summary: message, updatedAt: timestamp },
          });
          if (updated) await publishSessionChange(fresh, timestamp);
          return updated;
        });
      }

      return { expired, stuck, stopped, failed, dispatcherStale };
    },
  };
}
