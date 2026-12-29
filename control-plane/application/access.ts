import { ForbiddenError, NotFoundError, UnauthorizedError } from "../domain/errors.ts";
import { sha256Hex, timingSafeEqualHex } from "../domain/sha256.ts";
import type { AuthIdentity, SessionRecord, UserRecord } from "../domain/types.ts";
import type { ControlPlaneRepository } from "../ports/repository.ts";

export type AccessConfig = {
  allowUnauthenticatedLocalMode: boolean;
  hostedEnvironment: "local" | "dev";
  runnerSharedSecret: string | undefined;
  /** Still accepted while a rotated `runnerSharedSecret` rolls out. */
  previousRunnerSharedSecret?: string;
};

export type RequestContext = {
  identity: AuthIdentity | null;
  /** Set only by the AWS_IAM routes, for a principal on the runner allowlist. */
  runnerIamAuthorized?: boolean;
  /** Runner secrets loaded for this request (Secrets Manager); replaces the configured ones. */
  runnerSecrets?: readonly string[];
};

export function learnerOwnerKey(ctx: RequestContext, config: AccessConfig): string | null {
  if (ctx.identity) return ctx.identity.tokenIdentifier;
  if (config.allowUnauthenticatedLocalMode) {
    // Escape hatch exists for local development only (ADR 0007): a dev
    // deployment that carries it would expose every learner's sessions.
    if (config.hostedEnvironment === "dev") {
      throw new ForbiddenError("Unauthenticated local mode is not allowed in the dev environment");
    }
    return null;
  }
  throw new UnauthorizedError("Authentication required");
}

/** How a signed-in learner is named to operators; never taken from the browser. */
export function displayNameFor(identity: { subject: string; name?: string; email?: string }): string {
  return identity.name?.trim() || identity.email?.trim() || `Learner ${identity.subject.slice(-8)}`;
}

/**
 * `displayNameFor`, except that a token without profile claims (every call but
 * `users:syncCurrent` carries only an access token) uses the stored account name.
 */
export async function resolveDisplayName(repo: ControlPlaneRepository, identity: AuthIdentity): Promise<string> {
  if (identity.name?.trim() || identity.email?.trim()) return displayNameFor(identity);
  const stored = await repo.getUserByTokenIdentifier(identity.tokenIdentifier);
  return stored?.displayName ?? displayNameFor(identity);
}

export async function currentUser(
  repo: ControlPlaneRepository,
  ctx: RequestContext,
): Promise<UserRecord | null> {
  if (!ctx.identity) return null;
  return await repo.getUserByTokenIdentifier(ctx.identity.tokenIdentifier);
}

export async function isOperator(
  repo: ControlPlaneRepository,
  ctx: RequestContext,
  config: AccessConfig,
): Promise<boolean> {
  const ownerKey = learnerOwnerKey(ctx, config);
  if (ownerKey === null) return true;
  const user = await currentUser(repo, ctx);
  return user?.role === "operator";
}

export async function requireOperator(
  repo: ControlPlaneRepository,
  ctx: RequestContext,
  config: AccessConfig,
): Promise<void> {
  if (!(await isOperator(repo, ctx, config))) {
    throw new ForbiddenError("Operator role required");
  }
}

export async function requireSessionOwner(
  repo: ControlPlaneRepository,
  ctx: RequestContext,
  config: AccessConfig,
  session: SessionRecord | null,
  { allowOperator = false }: { allowOperator?: boolean } = {},
): Promise<SessionRecord> {
  if (!session) throw new NotFoundError("Session not found");
  const ownerKey = learnerOwnerKey(ctx, config);
  if (
    ownerKey !== null &&
    session.sessionOwnerKey !== ownerKey &&
    !(allowOperator && (await isOperator(repo, ctx, config)))
  ) {
    throw new NotFoundError("Session not found");
  }
  return session;
}

/**
 * Authorizes platform runner calls (dispatcher, gateway). Accepts either:
 * 1) AWS API Gateway IAM SigV4 authorization of an allowlisted role, OR
 * 2) Timing-safe SHA-256 comparison with the current or previous shared secret.
 */
export function requireRunnerAuth(
  providedSecret: string | undefined,
  ctx: RequestContext,
  config: AccessConfig,
): void {
  if (ctx.runnerIamAuthorized) return;
  const accepted = (
    ctx.runnerSecrets ?? [config.runnerSharedSecret, config.previousRunnerSharedSecret]
  ).filter((secret): secret is string => Boolean(secret));
  if (typeof providedSecret === "string" && providedSecret.length > 0) {
    const providedHash = sha256Hex(providedSecret);
    if (accepted.some((secret) => timingSafeEqualHex(providedHash, sha256Hex(secret)))) return;
  }
  throw new UnauthorizedError("Runner authorization failed");
}

export function requireSessionAgent(session: SessionRecord, token: string, nowMs: number): void {
  if (!session.agentTokenHash || !session.agentTokenExpiresAt) {
    throw new UnauthorizedError("Session agent authorization failed");
  }
  if (nowMs > session.agentTokenExpiresAt) {
    throw new UnauthorizedError("Session agent token has expired");
  }
  if (typeof token !== "string" || token.length < 32) {
    throw new UnauthorizedError("Session agent authorization failed");
  }
  if (!timingSafeEqualHex(sha256Hex(token), session.agentTokenHash)) {
    throw new UnauthorizedError("Session agent authorization failed");
  }
}

export function hashAgentToken(token: string): string {
  return sha256Hex(token);
}
