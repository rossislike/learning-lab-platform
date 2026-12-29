import { ConflictError } from "../domain/errors.ts";
import {
  BOOTSTRAP_CODE_TTL_MS,
  CODE_PATTERN,
  ENDPOINT_SCOPES,
  bootstrapRejection,
  grantExpiry,
  grantRejection,
  type EndpointScope,
} from "../domain/accessPolicy.ts";
import { generateHexSecret, generateSortableId } from "../domain/ids.ts";
import { canUseWorkspace } from "../domain/sessionLifecycle.ts";
import { sha256Hex, timingSafeEqualHex } from "../domain/sha256.ts";
import type { AccessGrantRecord, BootstrapCodeRecord } from "../domain/types.ts";
import type { Clock, ControlPlaneRepository } from "../ports/repository.ts";
import { requireRunnerAuth, requireSessionOwner, type AccessConfig, type RequestContext } from "./access.ts";

export function createWorkspaceAccessService({
  repo,
  clock,
  config,
}: {
  repo: ControlPlaneRepository;
  clock: Clock;
  config: AccessConfig;
}) {
  return {
    async issueBootstrap(ctx: RequestContext, args: { sessionId: string }) {
      const session = await requireSessionOwner(repo, ctx, config, await repo.getSession(args.sessionId));
      if (!canUseWorkspace(session.status) || !session.routeId) {
        throw new ConflictError("Session workspace is not available yet");
      }
      const lab = await repo.getLabById(session.labId);
      const tabs = lab?.tabs ?? ["terminal"];
      const scopes: EndpointScope[] = tabs.includes("preview") ? [...ENDPOINT_SCOPES] : ["workspace"];
      const timestamp = clock.now();
      const expiresAt = timestamp + BOOTSTRAP_CODE_TTL_MS;
      const codes: Partial<Record<EndpointScope, string>> = {};
      const records: BootstrapCodeRecord[] = [];

      for (const scope of scopes) {
        const code = generateHexSecret();
        codes[scope] = code;
        records.push({
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          routeId: session.routeId,
          scope,
          ownerKey: session.sessionOwnerKey ?? "",
          codeHash: sha256Hex(code),
          createdAt: timestamp,
          expiresAt,
        });
      }

      await repo.createBootstrapCodes({
        codes: records,
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "info",
          message: `Workspace bootstrap codes issued (${scopes.join(", ")})`,
          createdAt: timestamp,
        },
      });

      return { routeId: session.routeId, scopes, codes, expiresAt };
    },

    async consumeBootstrap(
      ctx: RequestContext,
      args: { runnerSecret?: string; code: string; routeId: string; scope: EndpointScope },
    ) {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const timestamp = clock.now();
      if (!CODE_PATTERN.test(args.code)) return { ok: false as const, reason: "malformed" };

      const codeHash = sha256Hex(args.code);
      const record = await repo.getBootstrapCodeByHash(codeHash);
      const session = record ? await repo.getSession(record.sessionId) : null;
      const rejection = bootstrapRejection(record, {
        routeId: args.routeId,
        scope: args.scope,
        now: timestamp,
        sessionUsable: Boolean(session && canUseWorkspace(session.status) && session.routeId === args.routeId),
      });

      if (rejection || !record || !session) {
        const reason = rejection ?? "unknown";
        if (record) {
          await repo.appendSessionEvent({
            _id: generateSortableId(timestamp),
            sessionId: record.sessionId,
            level: "warn",
            message: `Bootstrap rejected (${reason})`,
            createdAt: timestamp,
          });
        }
        return { ok: false as const, reason };
      }

      const verifier = generateHexSecret();
      const grantId = generateSortableId(timestamp);
      const expiresAt = grantExpiry(timestamp, session.expiresAt);
      const grant: AccessGrantRecord = {
        _id: grantId,
        sessionId: session._id,
        routeId: args.routeId,
        scope: args.scope,
        role: "owner",
        ownerKey: record.ownerKey,
        verifierHash: sha256Hex(verifier),
        status: "active",
        issuedAt: timestamp,
        expiresAt,
      };

      const consumed = await repo.consumeBootstrapAtomic({
        codeHash,
        consumedAt: timestamp,
        grant,
        event: {
          _id: generateSortableId(timestamp),
          sessionId: session._id,
          level: "info",
          message: `Workspace access granted (${args.scope})`,
          createdAt: timestamp,
        },
      });

      if (!consumed.ok) {
        await repo.appendSessionEvent({
          _id: generateSortableId(timestamp),
          sessionId: record.sessionId,
          level: "warn",
          message: "Bootstrap rejected (consumed)",
          createdAt: timestamp,
        });
        return { ok: false as const, reason: "consumed" };
      }

      return { ok: true as const, grantId, verifier, sessionId: session._id, expiresAt };
    },

    async checkGrant(
      ctx: RequestContext,
      args: {
        runnerSecret?: string;
        grantId: string;
        verifier: string;
        routeId: string;
        scope: EndpointScope;
      },
    ) {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const record = await repo.getAccessGrant(args.grantId);
      const session = record ? await repo.getSession(record.sessionId) : null;
      const verifierMatches = Boolean(
        record &&
          CODE_PATTERN.test(args.verifier) &&
          timingSafeEqualHex(sha256Hex(args.verifier), record.verifierHash),
      );
      const rejection = grantRejection(record, {
        routeId: args.routeId,
        scope: args.scope,
        now: clock.now(),
        sessionUsable: Boolean(session && canUseWorkspace(session.status) && session.routeId === args.routeId),
        verifierMatches,
      });
      if (rejection || !record) return { ok: false as const, reason: rejection ?? "unknown" };
      return { ok: true as const, sessionId: record.sessionId, expiresAt: record.expiresAt };
    },

    async resolveRoute(ctx: RequestContext, args: { runnerSecret?: string; routeId: string }) {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      const route = await repo.getRoute(args.routeId);
      if (!route) return null;
      return {
        sessionId: route.sessionId,
        status: route.status,
        usable: canUseWorkspace(route.status) && Boolean(route.podIp),
        podIp: route.podIp ?? null,
        agentPort: route.agentPort ?? null,
        previewPort: route.previewPort ?? null,
        expiresAt: route.expiresAt,
      };
    },

    async revokeGrant(ctx: RequestContext, args: { runnerSecret?: string; grantId: string; reason?: string }) {
      requireRunnerAuth(args.runnerSecret, ctx, config);
      return await repo.revokeAccessGrant(args.grantId, args.reason ?? "logout", clock.now());
    },
  };
}
