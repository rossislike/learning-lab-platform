import type { RunnerHeartbeatRecord } from "../domain/types.ts";
import type { Clock, ControlPlaneRepository, EventPublisher } from "../ports/repository.ts";
import { requireRunnerAuth, type AccessConfig, type RequestContext } from "./access.ts";

export function createRunnersService({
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
  return {
    async heartbeat(
      ctx: RequestContext,
      args: {
        runnerSecret?: string;
        runner: "kubernetes";
        runnerId: string;
        pollMs: number;
        pid?: number;
        hostname?: string;
      },
    ): Promise<string> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const now = clock.now();
      const record = await repo.upsertRunnerHeartbeat({
        runner: args.runner,
        runnerId: args.runnerId,
        pollMs: args.pollMs,
        ...(args.pid !== undefined ? { pid: args.pid } : {}),
        ...(args.hostname !== undefined ? { hostname: args.hostname } : {}),
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      });
      await publisher?.publish([{ channel: "/default/public/runners", kind: "runners", timestamp: now }]);
      return record.runnerId;
    },

    async latest(args: { runner: "kubernetes" }): Promise<RunnerHeartbeatRecord | null> {
      const heartbeats = await repo.listRunnerHeartbeats(args.runner);
      return heartbeats.sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0] ?? null;
    },

    async acquireLease(
      ctx: RequestContext,
      args: {
        runnerSecret?: string;
        name: string;
        holder: string;
        ttlMs: number;
      },
    ): Promise<boolean> {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const now = clock.now();
      const ttlMs = Math.min(Math.max(args.ttlMs, 1000), 5 * 60 * 1000);
      return await repo.acquireLease({
        name: args.name,
        holder: args.holder,
        now,
        expiresAt: now + ttlMs,
      });
    },
  };
}
