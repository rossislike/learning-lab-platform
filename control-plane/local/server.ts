// Local development control-plane server (used by `npm run dev:all` with kind + Vite).
// Runs the exact same hexagonal ControlPlane core and HTTP router as AWS Lambda:
// - Uses DynamoDB Local when DYNAMODB_ENDPOINT is set (creating the table if needed),
//   or the in-memory transactional repository otherwise (zero external dependencies).
// - Streams live invalidations to the browser over GET /api/v1/events (SSE).
// - Runs the 5-minute expiry sweep timer locally.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createControlPlane, readControlPlaneConfig } from "../application/index.ts";
import { InMemoryControlPlaneRepository } from "../adapters/dynamodb/inMemoryRepository.ts";
import { DynamoDbControlPlaneRepository } from "../adapters/dynamodb/repository.ts";
import { buildCreateTableInput } from "../adapters/dynamodb/tableSchema.ts";
import { createCognitoJwtVerifier } from "../adapters/http/cognitoJwt.ts";
import { createHttpRouter } from "../adapters/http/router.ts";
import { configuredHostedEnvironment } from "../domain/scenarioArtifactPolicy.ts";
import type { DomainChangeEvent } from "../domain/types.ts";
import type { ControlPlaneRepository, EventPublisher } from "../ports/repository.ts";

// Learner code runs on pv-*.lab.localhost, so "anything on localhost" is not a
// trusted origin: only the dashboard's own are (Vite, and the gateway's app host).
const DASHBOARD_ORIGINS = ["http://localhost:5174", "http://127.0.0.1:5174", "http://app.lab.localhost:8080"];

function trustedOrigins(extra: string | undefined): ReadonlySet<string> {
  const configured = (extra ?? "").split(",").map((origin) => origin.trim()).filter(Boolean);
  if (configured.includes("*")) throw new Error("LOCAL_ALLOWED_ORIGINS must list exact origins, not *");
  return new Set([...DASHBOARD_ORIGINS, ...configured]);
}

async function ensureLocalTable(client: DynamoDBClient, tableName: string) {
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
  } catch (error) {
    if ((error as { name?: string })?.name !== "ResourceNotFoundException") throw error;
    await client.send(new CreateTableCommand(buildCreateTableInput(tableName)));
  }
}

export async function startLocalControlPlane({
  env = process.env,
  host = env.CONTROL_PLANE_HOST ?? "127.0.0.1",
  port = Number(env.CONTROL_PLANE_PORT ?? 8787),
  autoSeed = true,
  sweepIntervalMs = 5 * 60 * 1000,
}: {
  host?: string;
  port?: number;
  env?: Record<string, string | undefined>;
  autoSeed?: boolean;
  sweepIntervalMs?: number;
} = {}) {
  let repo: ControlPlaneRepository;
  if (env.DYNAMODB_ENDPOINT) {
    const tableName = env.TABLE_NAME ?? "learning-lab-local-control-plane";
    const client = new DynamoDBClient({
      region: env.AWS_REGION ?? "us-east-2",
      endpoint: env.DYNAMODB_ENDPOINT,
      credentials: { accessKeyId: "local", secretAccessKey: "local" },
    });
    await ensureLocalTable(client, tableName);
    repo = new DynamoDbControlPlaneRepository({ client, tableName });
  } else {
    repo = new InMemoryControlPlaneRepository();
  }

  const sseClients = new Set<ServerResponse>();
  const publisher: EventPublisher = {
    async publish(events: DomainChangeEvent[]) {
      if (sseClients.size === 0 || events.length === 0) return;
      for (const event of events) {
        const frame = `data: ${JSON.stringify(event)}\n\n`;
        for (const res of sseClients) {
          if (!res.writableEnded) res.write(frame);
        }
      }
    },
  };

  const config = readControlPlaneConfig(env);
  // `readControlPlaneConfig` takes a mistyped "dev" for local; this throws on it.
  const hostedEnvironment = configuredHostedEnvironment(env.HOSTED_ENVIRONMENT ?? "local");
  if (config.allowUnauthenticatedLocalMode && hostedEnvironment === "dev") {
    throw new Error("ALLOW_UNAUTHENTICATED_LOCAL_MODE=true is refused when HOSTED_ENVIRONMENT=dev");
  }
  const allowedOrigins = trustedOrigins(env.LOCAL_ALLOWED_ORIGINS);
  const jwtVerifier =
    env.COGNITO_USER_POOL_ID && env.COGNITO_CLIENT_ID
      ? createCognitoJwtVerifier({
          userPoolId: env.COGNITO_USER_POOL_ID,
          clientId: env.COGNITO_CLIENT_ID,
        })
      : undefined;
  if (!config.allowUnauthenticatedLocalMode && !jwtVerifier) {
    throw new Error("COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID are required unless ALLOW_UNAUTHENTICATED_LOCAL_MODE=true (never with HOSTED_ENVIRONMENT=dev)");
  }

  const app = createControlPlane({ repo, config, publisher });

  if (autoSeed) {
    const seeded = await app.labs.seedCatalogInternal();
    console.log(`[control-plane] seeded ${seeded.length} scenarios`);
  }

  const router = createHttpRouter({
    app,
    jwtVerifier,
    corsOrigin: (origin) => (origin && allowedOrigins.has(origin) ? origin : undefined),
    allowUnauthenticatedLocalMode: config.allowUnauthenticatedLocalMode,
  });

  /**
   * Any website can make the browser send requests to this loopback server. A
   * foreign Origin is refused outright; requiring JSON means a cross-origin
   * request that hides its Origin still needs a preflight, which gets no CORS answer.
   */
  function refusal(req: IncomingMessage): { statusCode: number; errorMessage: string } | null {
    const { origin } = req.headers;
    if (origin && !allowedOrigins.has(origin)) return { statusCode: 403, errorMessage: "Origin not allowed" };
    if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
      return { statusCode: 415, errorMessage: "Content-Type must be application/json" };
    }
    return null;
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    const refused = refusal(req);
    if (refused) {
      res.writeHead(refused.statusCode, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: "error", errorMessage: refused.errorMessage }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/events") {
      const allowOrigin = req.headers.origin;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...(allowOrigin ? { "access-control-allow-origin": allowOrigin, vary: "Origin" } : {}),
      });
      res.write(`data: ${JSON.stringify({ kind: "connected", timestamp: Date.now() })}\n\n`);
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 25_000);
      req.on("close", () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    const body = req.method === "POST" ? await readBody(req) : undefined;
    const response = await router({
      method: req.method ?? "GET",
      path: url.pathname,
      headers,
      body,
    });
    res.writeHead(response.statusCode, response.headers);
    res.end(response.body);
  });

  const sweepTimer =
    sweepIntervalMs > 0
      ? setInterval(() => {
          void app.sessions.sweep().catch((error) => {
            console.error("[control-plane] sweep failed:", error);
          });
        }, sweepIntervalMs)
      : null;
  sweepTimer?.unref();

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}`;
  console.log(
    `[control-plane] listening on ${host}:${actualPort} (store=${env.DYNAMODB_ENDPOINT ? "dynamodb-local" : "in-memory"})`,
  );

  return {
    app,
    repo,
    url,
    close: async () => {
      if (sweepTimer) clearInterval(sweepTimer);
      for (const client of sseClients) client.end();
      sseClients.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
