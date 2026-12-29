// AWS AppSync Events channel namespace handler (APPSYNC_JS runtime).
// - Publishing is restricted to AWS_IAM (the DynamoDB Streams CDC publisher Lambda).
// - Subscribing enforces channel-level ownership against the authenticated Cognito JWT.
import { util } from "@aws-appsync/utils";

export function onPublish(ctx) {
  // Only the IAM-authenticated streamPublisher Lambda may publish events.
  if (ctx.identity && ctx.identity.accountId) {
    return ctx.events;
  }
  util.unauthorized();
}

export function onSubscribe(ctx) {
  const channel = ctx.info.channel.path;
  const sub = ctx.identity && ctx.identity.sub;
  if (!sub) {
    util.unauthorized();
  }

  // Public authenticated channels: catalog & dispatcher liveness.
  if (channel === "/default/public/runners" || channel === "/default/public/catalog") {
    return;
  }

  // Owner-scoped channels: /default/owner/<sub>/sessions and /default/owner/<sub>/steps.
  // They carry invalidations only; the data is fetched via the owner-verified API.
  if (channel === `/default/owner/${sub}/sessions` || channel === `/default/owner/${sub}/steps`) {
    return;
  }

  // Operator channel: requires Cognito "operators" group membership if configured,
  // and delivers only sessionId/status invalidations (full data stays API-gated).
  if (channel === "/default/operators/sessions") {
    const groups = (ctx.identity && ctx.identity.groups) || [];
    if (groups.indexOf("operators") >= 0) {
      return;
    }
    util.unauthorized();
  }

  util.unauthorized();
}
