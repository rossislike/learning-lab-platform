import { UnauthorizedError, ValidationError, NotFoundError, ConflictError } from "../domain/errors.ts";
import { generateSortableId } from "../domain/ids.ts";
import type { UserRecord } from "../domain/types.ts";
import type { Clock, ControlPlaneRepository } from "../ports/repository.ts";
import { currentUser, isOperator, resolveDisplayName, type AccessConfig, type RequestContext } from "./access.ts";

export function createUsersService({
  repo,
  clock,
  config,
}: {
  repo: ControlPlaneRepository;
  clock: Clock;
  config: AccessConfig;
}) {
  return {
    async syncCurrent(ctx: RequestContext): Promise<UserRecord> {
      if (!ctx.identity) throw new UnauthorizedError("Authentication required");
      const timestamp = clock.now();
      return await repo.upsertUser({
        tokenIdentifier: ctx.identity.tokenIdentifier,
        subject: ctx.identity.subject,
        displayName: await resolveDisplayName(repo, ctx.identity),
        ...(ctx.identity.email ? { email: ctx.identity.email } : {}),
        ...(ctx.identity.pictureUrl ? { imageUrl: ctx.identity.pictureUrl } : {}),
        timestamp,
        newUserId: generateSortableId(timestamp),
      });
    },

    async current(ctx: RequestContext): Promise<UserRecord | null> {
      return await currentUser(repo, ctx);
    },

    async viewer(ctx: RequestContext): Promise<{ user: UserRecord | null; operator: boolean }> {
      const user = ctx.identity ? await currentUser(repo, ctx) : null;
      let operator = false;
      try {
        operator = await isOperator(repo, ctx, config);
      } catch {
        operator = false;
      }
      return { user, operator };
    },

    /** Admin-only (never exposed over public HTTP): grant or revoke operator role. */
    async grantOperator(args: {
      email?: string;
      subject?: string;
      revoke?: boolean;
    }): Promise<{ userId: string; displayName: string; operator: boolean }> {
      if (!args.email && !args.subject) {
        throw new ValidationError("email or subject is required");
      }
      let match: UserRecord | null = null;
      if (args.subject) {
        const matches = await repo.listUsersBySubject(args.subject);
        if (matches.length > 1) {
          throw new ConflictError(`${matches.length} accounts share this subject`);
        }
        match = matches[0] ?? null;
      } else {
        const matches = await repo.listUsersByEmail(args.email!.toLowerCase());
        if (matches.length > 1) {
          throw new ConflictError(
            `${matches.length} accounts share this email; pass subject instead (Cognito user sub)`,
          );
        }
        match = matches[0] ?? null;
      }
      // The indexes are eventually consistent: grant only to an account that
      // still carries the requested subject or email.
      const user = match ? await repo.getUserByTokenIdentifier(match.tokenIdentifier) : null;
      const stillMatches = args.subject
        ? user?.subject === args.subject
        : user?.email?.toLowerCase() === args.email!.toLowerCase();
      if (!user || !stillMatches) {
        throw new NotFoundError("No account matches; the user must sign in once first");
      }
      await repo.setUserRole(user.tokenIdentifier, args.revoke ? undefined : "operator", clock.now());
      return { userId: user._id, displayName: user.displayName, operator: !args.revoke };
    },
  };
}
