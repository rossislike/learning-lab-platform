// Unified HTTP RPC router (Anti-Corruption Layer for runners/agent + browser API).
//
// Exposes:
//   GET  /health
//   POST /api/v1/query, /api/v1/mutation    browser RPC; a verified Cognito identity is required
//   POST /api/query, /api/mutation          runners (shared secret) and the session agent (session token)
//   POST /api/iam/query, /api/iam/mutation  runners authorized by API Gateway IAM (SigV4)
//
// In unauthenticated local mode, v1 needs no identity and /api/* also serves
// the browser paths.
//
// Internal/admin operations (`labs:seedCatalogInternal`, `scenarioArtifacts:approve`,
// `users:grantOperator`, `sessions:sweep`) are NOT exposed over HTTP; they execute
// exclusively via the IAM-only admin Lambda or EventBridge sweep Lambda.

import { randomUUID } from "node:crypto";
import type { ControlPlane } from "../../application/index.ts";
import type { RequestContext } from "../../application/access.ts";
import {
  ControlPlaneError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../domain/errors.ts";
import type { EndpointScope } from "../../domain/accessPolicy.ts";
import type { AuthIdentity } from "../../domain/types.ts";
import type { JwtVerifier } from "./cognitoJwt.ts";
import type { RunnerSecretsLoader } from "./secrets.ts";

export type HttpRequest = {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string | undefined;
  /** The AWS_IAM authorizer ran and the principal is an allowlisted runner. */
  runnerIamAuthorized?: boolean;
  /** Correlates a sanitized 500 with the log line that has the details. */
  requestId?: string;
};

export type HttpResponse = {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
};

export const BROWSER_QUERY_PATHS: ReadonlySet<string> = new Set([
  "areas:list",
  "areas:getBySlug",
  "labs:list",
  "labs:listByArea",
  "labs:getBySlug",
  "labs:get",
  "users:viewer",
  "users:current",
  "progress:completedLabs",
  "progress:exerciseTimes",
  "runners:latest",
  "sessions:list",
  "sessions:listAll",
  "sessions:getWithEvents",
  "steps:listForSession",
]);

export const BROWSER_MUTATION_PATHS: ReadonlySet<string> = new Set([
  "users:syncCurrent",
  "labs:seedScenarios",
  "sessions:request",
  "sessions:stop",
  "steps:setCurrentStep",
  "workspaceAccess:issueBootstrap",
]);

export const RUNNER_QUERY_PATHS: ReadonlySet<string> = new Set([
  "sessions:listForDispatcher",
  "workspaceAccess:checkGrant",
  "workspaceAccess:resolveRoute",
]);

export const RUNNER_MUTATION_PATHS: ReadonlySet<string> = new Set([
  "runners:heartbeat",
  "runners:acquireLease",
  "sessions:markStarting",
  "sessions:issueAgentToken",
  "sessions:updateRunnerMetadata",
  "sessions:markRunning",
  "sessions:markErrored",
  "sessions:markExpired",
  "sessions:markCleaned",
  "workspaceAccess:consumeBootstrap",
  "workspaceAccess:revokeGrant",
]);

/** Called by the session agent, which authenticates with its session token. */
export const AGENT_MUTATION_PATHS: ReadonlySet<string> = new Set(["steps:recordStepResult"]);

/** Browser paths that answer without a signed-in learner. */
const ANONYMOUS_BROWSER_PATHS: ReadonlySet<string> = new Set(["users:viewer"]);

type Route = { surface: "acl" | "browser" | "iam"; kind: "query" | "mutation" };

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["/api/query", { surface: "acl", kind: "query" }],
  ["/api/mutation", { surface: "acl", kind: "mutation" }],
  ["/api/v1/query", { surface: "browser", kind: "query" }],
  ["/api/v1/mutation", { surface: "browser", kind: "mutation" }],
  ["/api/iam/query", { surface: "iam", kind: "query" }],
  ["/api/iam/mutation", { surface: "iam", kind: "mutation" }],
]);

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function jsonResponse(statusCode: number, payload: unknown, extraHeaders: Record<string, string> = {}): HttpResponse {
  return {
    statusCode,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string") throw new ValidationError(`${key} must be a string`);
  return val;
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") throw new ValidationError(`${key} must be a string`);
  return val;
}

function requireNumber(args: Record<string, unknown>, key: string): number {
  const val = args[key];
  if (typeof val !== "number" || !Number.isFinite(val)) throw new ValidationError(`${key} must be a number`);
  return val;
}

function optNumber(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) throw new ValidationError(`${key} must be a number`);
  return val;
}

function requireBoolean(args: Record<string, unknown>, key: string): boolean {
  const val = args[key];
  if (typeof val !== "boolean") throw new ValidationError(`${key} must be a boolean`);
  return val;
}

function requireScope(args: Record<string, unknown>, key: string): EndpointScope {
  const val = requireString(args, key);
  if (val !== "workspace" && val !== "preview") throw new ValidationError(`${key} must be workspace or preview`);
  return val;
}

export function createHttpRouter({
  app,
  jwtVerifier,
  corsOrigin,
  loadRunnerSecrets,
  allowUnauthenticatedLocalMode = false,
}: {
  app: ControlPlane;
  jwtVerifier?: JwtVerifier;
  /** Called only for runner paths that authenticate with the shared secret. */
  loadRunnerSecrets?: RunnerSecretsLoader;
  allowUnauthenticatedLocalMode?: boolean;
  corsOrigin?: string | ((origin: string | undefined) => string | undefined);
}) {
  function corsHeaders(req: HttpRequest): Record<string, string> {
    const origin = headerValue(req.headers, "origin");
    const allowed = typeof corsOrigin === "function" ? corsOrigin(origin) : corsOrigin;
    if (!allowed) return {};
    return {
      "access-control-allow-origin": allowed,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, x-id-token",
      vary: "Origin",
    };
  }

  async function verifiedIdentity(req: HttpRequest): Promise<AuthIdentity | null> {
    const authHeader = headerValue(req.headers, "authorization");
    if (!jwtVerifier || !authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) return null;
    return await jwtVerifier.verifyBearer(token, headerValue(req.headers, "x-id-token")?.trim());
  }

  /** Decides whether `rpcPath` is served on this route, and as whom. */
  async function authorize({ surface, kind }: Route, rpcPath: string, req: HttpRequest): Promise<RequestContext> {
    const isRunnerPath = (kind === "query" ? RUNNER_QUERY_PATHS : RUNNER_MUTATION_PATHS).has(rpcPath);
    const isBrowserPath = (kind === "query" ? BROWSER_QUERY_PATHS : BROWSER_MUTATION_PATHS).has(rpcPath);
    const isAgentPath = kind === "mutation" && AGENT_MUTATION_PATHS.has(rpcPath);

    if (surface === "iam" && isRunnerPath) {
      if (req.runnerIamAuthorized !== true) throw new ForbiddenError("Principal is not an allowed runner");
      return { identity: null, runnerIamAuthorized: true };
    }
    if (surface === "acl" && isRunnerPath) {
      return { identity: null, ...(loadRunnerSecrets ? { runnerSecrets: await loadRunnerSecrets() } : {}) };
    }
    if (surface === "acl" && isAgentPath) return { identity: null };
    if (isBrowserPath && (surface === "browser" || (surface === "acl" && allowUnauthenticatedLocalMode))) {
      const identity = await verifiedIdentity(req);
      if (!identity && !allowUnauthenticatedLocalMode && !ANONYMOUS_BROWSER_PATHS.has(rpcPath)) {
        throw new UnauthorizedError("Authentication required");
      }
      return { identity };
    }
    throw new NotFoundError(`Unknown ${kind}: ${rpcPath}`);
  }

  async function dispatchQuery(path: string, args: Record<string, unknown>, ctx: RequestContext): Promise<unknown> {
    switch (path) {
      case "areas:list":
        return await app.areas.list();
      case "areas:getBySlug":
        return await app.areas.getBySlug(requireString(args, "slug"));
      case "labs:list":
        return await app.labs.list();
      case "labs:listByArea":
        return await app.labs.listByArea(requireString(args, "area"));
      case "labs:getBySlug":
        return await app.labs.getBySlug(requireString(args, "slug"));
      case "labs:get":
        return await app.labs.get(requireString(args, "labId"));
      case "users:viewer":
        return await app.users.viewer(ctx);
      case "users:current":
        return await app.users.current(ctx);
      case "progress:completedLabs":
        return await app.progress.completedLabs(ctx);
      case "progress:exerciseTimes":
        return await app.progress.exerciseTimes(ctx);
      case "runners:latest": {
        const runner = requireString(args, "runner");
        if (runner !== "kubernetes") throw new ValidationError("runner must be kubernetes");
        return await app.runners.latest({ runner });
      }
      case "sessions:list":
        return await app.sessions.list(ctx);
      case "sessions:listAll":
        return await app.sessions.listAll(ctx);
      case "sessions:getWithEvents":
        return await app.sessions.getWithEvents(ctx, { sessionId: requireString(args, "sessionId") });
      case "sessions:listForDispatcher":
        return await app.sessions.listForDispatcher(ctx, { runnerSecret: optString(args, "runnerSecret") });
      case "steps:listForSession":
        return await app.steps.listForSession(ctx, { sessionId: requireString(args, "sessionId") });
      case "workspaceAccess:checkGrant":
        return await app.workspaceAccess.checkGrant(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          grantId: requireString(args, "grantId"),
          verifier: requireString(args, "verifier"),
          routeId: requireString(args, "routeId"),
          scope: requireScope(args, "scope"),
        });
      case "workspaceAccess:resolveRoute":
        return await app.workspaceAccess.resolveRoute(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          routeId: requireString(args, "routeId"),
        });
      default:
        throw new NotFoundError(`Unknown query: ${path}`);
    }
  }

  async function dispatchMutation(
    path: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): Promise<unknown> {
    switch (path) {
      case "users:syncCurrent":
        return await app.users.syncCurrent(ctx);
      case "labs:seedScenarios":
        return await app.labs.seedScenarios(ctx);
      case "runners:heartbeat": {
        const runner = requireString(args, "runner");
        if (runner !== "kubernetes") throw new ValidationError("runner must be kubernetes");
        return await app.runners.heartbeat(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          runner,
          runnerId: requireString(args, "runnerId"),
          pollMs: requireNumber(args, "pollMs"),
          pid: optNumber(args, "pid"),
          hostname: optString(args, "hostname"),
        });
      }
      case "runners:acquireLease":
        return await app.runners.acquireLease(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          name: requireString(args, "name"),
          holder: requireString(args, "holder"),
          ttlMs: requireNumber(args, "ttlMs"),
        });
      case "sessions:request":
        return await app.sessions.request(ctx, {
          labId: requireString(args, "labId"),
          learnerLabel: requireString(args, "learnerLabel"),
          ttlSeconds: optNumber(args, "ttlSeconds"),
        });
      case "sessions:markStarting":
        return await app.sessions.markStarting(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
        });
      case "sessions:issueAgentToken":
        return await app.sessions.issueAgentToken(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
          leaseHolder: optString(args, "leaseHolder"),
        });
      case "sessions:updateRunnerMetadata":
        return await app.sessions.updateRunnerMetadata(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
          workspaceUrl: optString(args, "workspaceUrl"),
          previewUrl: optString(args, "previewUrl"),
          terminalUrl: optString(args, "terminalUrl"),
          editorProvider: optString(args, "editorProvider"),
          editorContainerName: optString(args, "editorContainerName"),
          editorPort: optNumber(args, "editorPort"),
          previewPort: optNumber(args, "previewPort"),
          toolsPort: optNumber(args, "toolsPort"),
          workspacePath: optString(args, "workspacePath"),
          runnerResourceId: optString(args, "runnerResourceId"),
          routeId: optString(args, "routeId"),
          podName: optString(args, "podName"),
          podIp: optString(args, "podIp"),
          agentPort: optNumber(args, "agentPort"),
        });
      case "sessions:markRunning":
        return await app.sessions.markRunning(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
          workspaceUrl: optString(args, "workspaceUrl"),
          previewUrl: optString(args, "previewUrl"),
          terminalUrl: optString(args, "terminalUrl"),
        });
      case "sessions:markErrored":
        return await app.sessions.markErrored(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
          message: requireString(args, "message"),
          raw: args.raw,
        });
      case "sessions:stop":
        await app.sessions.stop(ctx, {
          sessionId: requireString(args, "sessionId"),
          reason: optString(args, "reason"),
        });
        return null;
      case "sessions:markExpired":
        return await app.sessions.markExpired(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
          reason: optString(args, "reason"),
        });
      case "sessions:markCleaned":
        await app.sessions.markCleaned(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          sessionId: requireString(args, "sessionId"),
          summary: requireString(args, "summary"),
          raw: args.raw,
        });
        return null;
      case "steps:setCurrentStep":
        return await app.steps.setCurrentStep(ctx, {
          sessionId: requireString(args, "sessionId"),
          step: requireNumber(args, "step"),
        });
      case "steps:recordStepResult":
        return await app.steps.recordStepResult({
          sessionToken: requireString(args, "sessionToken"),
          sessionId: requireString(args, "sessionId"),
          stepIndex: requireNumber(args, "stepIndex"),
          passed: requireBoolean(args, "passed"),
          output: optString(args, "output"),
          idempotencyKey: optString(args, "idempotencyKey"),
        });
      case "workspaceAccess:issueBootstrap":
        return await app.workspaceAccess.issueBootstrap(ctx, {
          sessionId: requireString(args, "sessionId"),
        });
      case "workspaceAccess:consumeBootstrap":
        return await app.workspaceAccess.consumeBootstrap(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          code: requireString(args, "code"),
          routeId: requireString(args, "routeId"),
          scope: requireScope(args, "scope"),
        });
      case "workspaceAccess:revokeGrant":
        return await app.workspaceAccess.revokeGrant(ctx, {
          runnerSecret: optString(args, "runnerSecret"),
          grantId: requireString(args, "grantId"),
          reason: optString(args, "reason"),
        });
      default:
        throw new NotFoundError(`Unknown mutation: ${path}`);
    }
  }

  return async function handle(req: HttpRequest): Promise<HttpResponse> {
    const cors = corsHeaders(req);
    if (req.method === "OPTIONS") {
      return { statusCode: 204, headers: cors, body: "" };
    }

    if (req.method === "GET" && (req.path === "/health" || req.path === "/api/health")) {
      return jsonResponse(200, { ok: true }, cors);
    }

    const route = req.method === "POST" ? ROUTES.get(req.path) : undefined;
    if (!route) {
      return jsonResponse(404, { status: "error", code: "NOT_FOUND", errorMessage: "Route not found" }, cors);
    }

    let rpcPath: string | undefined;
    try {
      let body: unknown;
      try {
        body = JSON.parse(req.body || "{}");
      } catch {
        throw new ValidationError("Request body must be valid JSON");
      }
      const parsed = asObject(body, "Request body");
      if (typeof parsed.path !== "string" || !parsed.path) {
        throw new ValidationError("path is required");
      }
      rpcPath = parsed.path;
      const rpcArgs = asObject(parsed.args, "args");
      const ctx = await authorize(route, rpcPath, req);
      const value =
        route.kind === "query"
          ? await dispatchQuery(rpcPath, rpcArgs, ctx)
          : await dispatchMutation(rpcPath, rpcArgs, ctx);
      return jsonResponse(200, { status: "success", value: value === undefined ? null : value }, cors);
    } catch (error) {
      if (error instanceof ControlPlaneError) {
        return jsonResponse(
          error.statusCode,
          { status: "error", code: error.code, errorMessage: error.message },
          cors,
        );
      }
      // SDK errors name tables, ARNs and request details: log them, never return them.
      const requestId = req.requestId ?? randomUUID();
      console.error("[control-plane] unhandled error", { requestId, path: rpcPath, error });
      return jsonResponse(
        500,
        { status: "error", code: "INTERNAL_ERROR", errorMessage: "Internal server error", requestId },
        cors,
      );
    }
  };
}
