// Cloud integration test suite for a deployed branch-linked AWS serverless
// control-plane sandbox (`infra/aws/environments/sandbox`).
//
// Exercises the real AWS stack end-to-end:
//   1. API Gateway /health, CORS allowlist, and 404 handling
//   2. Auth & security boundaries (unauthenticated, forged JWT, ID token rejected
//      by scope check, wrong runner secret, closed /api/iam/*, closed local ACL)
//   3. Real Cognito users (AdminInitiateAuth), profile sync, and instant operator
//      grant/revoke via the IAM-only admin Lambda
//   4. Catalog queries and hosted scenario artifact approval enforcement
//   5. Full session + runner ACL (Secrets Manager) + atomic owner lock + cross-learner
//      isolation + workspace bootstrap/grant + session agent step recording + stop/cleanup
//   6. EventBridge sweep Lambda invocation
//   7. Real-time AppSync Events WebSocket auth (owner/operator channel isolation)
//      + DynamoDB Streams -> streamPublisher -> AppSync Events CDC delivery
//   8. SQS DLQ health (zero messages in stream-publisher-dlq and sweep-dlq)
//
// Usage:
//   npm run sandbox:test [-- --branch <name> | --sandbox <name>] [--allow-preapproved]
//   node scripts/sandbox-integration-test.mjs --outputs build/sandbox/<slug>/outputs.json

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { redactSecrets } from "./deploy-dev.mjs";
import {
  formatMarkdownCodeCell,
  loadSandboxOutputs,
  parseSandboxOutputs,
  resolveBackendConfig,
  validateSandboxOutputs,
} from "./deploy-sandbox.mjs";
import { describeArtifact } from "./publish-scenarios.mjs";
import { deriveSandboxIdentity, detectCurrentBranch, readFlagValue } from "./sandbox-name.mjs";
import { loadCatalog, projectRoot } from "./scenario-catalog.mjs";

const HTTP_REQUEST_TIMEOUT_MS = 30_000;
const APPSYNC_HANDSHAKE_TIMEOUT_MS = 15_000;
const APPSYNC_EVENT_TIMEOUT_MS = 20_000;
const APPROVED_SCENARIO_SLUG = "first-commit";
const UNAPPROVED_SCENARIO_SLUG = "empty-state";

export function decodeJwtPayload(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) throw new Error("Expected a 3-part JWT");
  const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

export function encodeAppSyncHeader(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function parseAppSyncEventPayloads(eventField) {
  const items = Array.isArray(eventField) ? eventField : [eventField];
  const parsed = [];
  for (const item of items) {
    if (typeof item === "string") {
      try {
        parsed.push(JSON.parse(item));
      } catch {
        // Ignore non-JSON frames.
      }
    } else if (item && typeof item === "object") {
      parsed.push(item);
    }
  }
  return parsed;
}

export function parseTestCliArgs(argv, env = process.env) {
  let branch;
  let sandboxOverride = env.SANDBOX_NAME_OVERRIDE || undefined;
  let outputsPath;
  let allowPreapproved = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--branch") {
      branch = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--sandbox") {
      sandboxOverride = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--outputs") {
      outputsPath = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--allow-preapproved") {
      allowPreapproved = true;
    } else {
      throw new Error(`[sandbox-test] unknown argument: ${arg}`);
    }
  }
  if (allowPreapproved && Boolean(env.CI)) {
    throw new Error("[sandbox-test] --allow-preapproved is not permitted when CI is set");
  }
  return { branch, sandboxOverride, outputsPath, allowPreapproved };
}

function runAws(args, { allowFailure = false, redact = [] } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn("aws", args, {
      cwd: projectRoot,
      env: { ...process.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => reject(new Error(`aws not found: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0 && !allowFailure) {
        return reject(new Error(redactSecrets(`aws ${args.join(" ")} exited ${code}\n${stderr.trim()}`, redact)));
      }
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function withTempJsonFile(payload, callback) {
  const dir = await mkdtemp(join(tmpdir(), "llp-sbx-test-"));
  const file = join(dir, "input.json");
  await writeFile(file, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  try {
    return await callback(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function invokeLambdaJson(functionName, region, payload, exec = runAws) {
  const dir = await mkdtemp(join(tmpdir(), "llp-sbx-invoke-"));
  const outFile = join(dir, "response.json");
  try {
    const { stdout } = await exec([
      "lambda", "invoke",
      "--function-name", functionName,
      "--region", region,
      "--cli-binary-format", "raw-in-base64-out",
      "--payload", JSON.stringify(payload),
      "--output", "json",
      outFile,
    ]);
    const meta = JSON.parse((stdout ?? "").trim() || "{}");
    const responseText = await readFile(outFile, "utf8");
    if (meta.FunctionError) {
      throw new Error(`Lambda ${functionName} failed (${meta.FunctionError}): ${responseText}`);
    }
    return JSON.parse(responseText.trim() || "null");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function readRunnerSecret(outputs, exec = runAws, env = process.env) {
  if (outputs.runner_secret_arn) {
    const { stdout } = await exec([
      "secretsmanager", "get-secret-value",
      "--secret-id", outputs.runner_secret_arn,
      "--region", outputs.aws_region,
      "--query", "SecretString",
      "--output", "text",
    ]);
    const raw = stdout.trim();
    if (!raw || raw === "None") throw new Error("RUNNER_SHARED_SECRET in Secrets Manager is empty");
    if (!raw.startsWith("{")) return raw;
    const parsed = JSON.parse(raw);
    if (typeof parsed.runnerSharedSecret !== "string" || !parsed.runnerSharedSecret) {
      throw new Error("Secrets Manager JSON does not contain runnerSharedSecret");
    }
    return parsed.runnerSharedSecret;
  }
  const fromEnv = env.RUNNER_SHARED_SECRET?.trim();
  if (fromEnv) return fromEnv;
  throw new Error("RUNNER_SHARED_SECRET is unavailable (neither runner_secret_arn nor RUNNER_SHARED_SECRET is set)");
}

export async function createEphemeralCognitoUser({ userPoolId, clientId, region, email, name }, exec = runAws) {
  const password = `Sbx!${randomBytes(12).toString("hex")}A1`;
  await exec(
    [
      "cognito-idp", "admin-create-user",
      "--user-pool-id", userPoolId,
      "--username", email,
      "--user-attributes",
      `Name=email,Value=${email}`,
      "Name=email_verified,Value=true",
      `Name=name,Value=${name}`,
      "--message-action", "SUPPRESS",
      "--region", region,
    ],
    { redact: [password] },
  );

  try {
    await withTempJsonFile(
      { UserPoolId: userPoolId, Username: email, Password: password, Permanent: true },
      (file) =>
        exec(["cognito-idp", "admin-set-user-password", "--cli-input-json", `file://${file}`, "--region", region], {
          redact: [password],
        }),
    );

    const authResp = await withTempJsonFile(
      {
        UserPoolId: userPoolId,
        ClientId: clientId,
        AuthFlow: "ADMIN_USER_PASSWORD_AUTH",
        AuthParameters: { USERNAME: email, PASSWORD: password },
      },
      (file) =>
        exec(
          ["cognito-idp", "admin-initiate-auth", "--cli-input-json", `file://${file}`, "--region", region, "--output", "json"],
          { redact: [password] },
        ),
    );

    const tokens = JSON.parse(authResp.stdout).AuthenticationResult;
    if (!tokens?.AccessToken || !tokens?.IdToken) {
      throw new Error(`Cognito AdminInitiateAuth did not return tokens for ${email}`);
    }
    const claims = decodeJwtPayload(tokens.AccessToken);
    return {
      email,
      name,
      sub: String(claims.sub),
      accessToken: tokens.AccessToken,
      idToken: tokens.IdToken,
    };
  } catch (error) {
    await deleteCognitoUser({ userPoolId, region, email }, exec).catch(() => {});
    throw error;
  }
}

async function deleteCognitoUser({ userPoolId, region, email }, exec = runAws) {
  await exec(
    ["cognito-idp", "admin-delete-user", "--user-pool-id", userPoolId, "--username", email, "--region", region],
    { allowFailure: true },
  );
}

function createApiClient(baseUrl) {
  const base = baseUrl.replace(/\/+$/, "");

  async function request(path, { method = "POST", headers = {}, body } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS),
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON response
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  async function rpc(surfacePath, rpcPath, args = {}, headers = {}) {
    return await request(surfacePath, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: { path: rpcPath, args, format: "json" },
    });
  }

  function learnerHeaders(user) {
    return {
      authorization: `Bearer ${user.accessToken}`,
      "x-id-token": user.idToken,
    };
  }

  async function expectSuccess(surfacePath, rpcPath, args = {}, headers = {}) {
    const res = await rpc(surfacePath, rpcPath, args, headers);
    assert.equal(
      res.status,
      200,
      `Expected HTTP 200 for ${surfacePath} ${rpcPath}, got ${res.status}: ${res.text.slice(0, 300)}`,
    );
    assert.equal(res.json?.status, "success", `Expected RPC success for ${rpcPath}, got: ${res.text.slice(0, 300)}`);
    return res.json.value;
  }

  return { request, rpc, learnerHeaders, expectSuccess };
}

/**
 * Connects to AWS AppSync Events WebSocket, verifies subscribe authorization on
 * the given channels, and exposes a waitForData() helper for CDC delivery checks.
 */
export function openAppSyncEventsClient({
  realtimeDomain,
  httpDomain,
  accessToken,
  WebSocketImpl = globalThis.WebSocket,
  handshakeTimeoutMs = APPSYNC_HANDSHAKE_TIMEOUT_MS,
}) {
  const authorization = { host: httpDomain, Authorization: accessToken };
  const url = `wss://${realtimeDomain.replace(/^wss?:\/\//, "").replace(/\/+$/, "")}/event/realtime`;
  const protocols = ["aws-appsync-event-ws", `header-${encodeAppSyncHeader(authorization)}`];
  const socket = new WebSocketImpl(url, protocols);

  const pendingSubscribes = new Map();
  const receivedData = [];
  const dataWaiters = [];
  let nextSubId = 1;
  let closed = false;
  let connectedSettled = false;
  let handshakeTimer = null;
  let rejectConnected = () => {};

  function settlePendingOnClose(reason) {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    if (!connectedSettled) {
      connectedSettled = true;
      rejectConnected(reason);
    }
    for (const [, waiter] of pendingSubscribes) {
      waiter.reject(reason);
    }
    pendingSubscribes.clear();
    while (dataWaiters.length > 0) {
      const waiter = dataWaiters.pop();
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
  }

  const connected = new Promise((resolveConn, rejectConn) => {
    rejectConnected = rejectConn;
    handshakeTimer = setTimeout(() => {
      if (!connectedSettled) {
        connectedSettled = true;
        handshakeTimer = null;
        rejectConn(new Error("AppSync Events connection_ack timed out"));
      }
    }, handshakeTimeoutMs);

    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ type: "connection_init" }));
    });

    socket.addEventListener("error", (event) => {
      const err = new Error(`AppSync Events WebSocket error: ${event?.message ?? "connection failed"}`);
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (!connectedSettled) {
        connectedSettled = true;
        rejectConn(err);
      }
    });

    socket.addEventListener("close", () => {
      closed = true;
      settlePendingOnClose(new Error("AppSync Events socket closed"));
    });

    socket.addEventListener("message", (event) => {
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (frame.type === "connection_ack") {
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        if (!connectedSettled) {
          connectedSettled = true;
          resolveConn();
        }
      } else if (frame.type === "connection_error") {
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        if (!connectedSettled) {
          connectedSettled = true;
          rejectConn(new Error(`AppSync Events connection_error: ${JSON.stringify(frame.errors ?? frame)}`));
        }
      } else if (frame.type === "subscribe_success" || frame.type === "subscribe_error") {
        const waiter = pendingSubscribes.get(frame.id);
        if (waiter) {
          pendingSubscribes.delete(frame.id);
          waiter.resolve({ ok: frame.type === "subscribe_success", frame });
        }
      } else if (frame.type === "data") {
        const payloads = parseAppSyncEventPayloads(frame.event);
        const record = { id: frame.id, payloads, raw: frame };
        receivedData.push(record);
        for (let i = dataWaiters.length - 1; i >= 0; i -= 1) {
          if (dataWaiters[i].predicate(record)) {
            const [matched] = dataWaiters.splice(i, 1);
            clearTimeout(matched.timer);
            matched.resolve(record);
          }
        }
      }
    });
  });

  async function subscribe(channel) {
    await connected;
    if (closed) throw new Error(`AppSync Events socket is closed (cannot subscribe to ${channel})`);
    const id = `sub-${nextSubId++}`;
    return await new Promise((resolveSub, rejectSub) => {
      const timer = setTimeout(() => {
        pendingSubscribes.delete(id);
        rejectSub(new Error(`AppSync subscribe timed out for ${channel}`));
      }, handshakeTimeoutMs);
      pendingSubscribes.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolveSub({ id, ...result });
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectSub(err);
        },
      });
      socket.send(JSON.stringify({ type: "subscribe", id, channel, authorization }));
    });
  }

  function waitForData(predicate, timeoutMs = APPSYNC_EVENT_TIMEOUT_MS) {
    const existing = receivedData.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (closed) return Promise.reject(new Error("AppSync Events socket closed before matching event arrived"));
    return new Promise((resolveData, rejectData) => {
      const timer = setTimeout(() => {
        const idx = dataWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) dataWaiters.splice(idx, 1);
        rejectData(new Error(`Timed out after ${timeoutMs}ms waiting for AppSync Events data frame`));
      }, timeoutMs);
      dataWaiters.push({ predicate, resolve: resolveData, reject: rejectData, timer });
    });
  }

  function close() {
    if (!closed) {
      closed = true;
      settlePendingOnClose(new Error("AppSync Events socket closed"));
      socket.close();
    }
  }

  return { connected, subscribe, waitForData, close };
}

async function eventually(fn, { timeoutMs = 5_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) throw lastError;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}

export function parseOutputsPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("[sandbox-test] outputs JSON must be an object");
  }
  // Accept either raw Terraform JSON (`{ k: { value } }`) or flattened outputs.json,
  // validating required outputs in both shapes.
  const isTerraformShape = Object.values(raw).some((v) => v && typeof v === "object" && !Array.isArray(v) && "value" in v);
  return isTerraformShape ? parseSandboxOutputs(JSON.stringify(raw)) : validateSandboxOutputs(raw);
}

async function resolveOutputs({ branch, sandboxOverride, outputsPath }) {
  if (outputsPath) {
    const raw = JSON.parse(await readFile(resolve(projectRoot, outputsPath), "utf8"));
    return parseOutputsPayload(raw);
  }
  const resolvedBranch = branch ?? detectCurrentBranch();
  const identity = deriveSandboxIdentity({ branch: resolvedBranch, sandboxOverride });
  const backend = await resolveBackendConfig();
  return await loadSandboxOutputs({ identity, backend });
}

async function runSuite(outputs, { allowPreapproved = false } = {}) {
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const api = createApiClient(outputs.api_url);
  const runnerSecret = await readRunnerSecret(outputs);
  const region = outputs.aws_region;

  let learnerA = null;
  let learnerB = null;
  let createdSessionId = null;
  let sessionCleaned = false;
  let appSyncClient = null;

  const results = [];

  async function runCase(name, fn) {
    const startedAt = Date.now();
    try {
      await fn();
      const durationMs = Date.now() - startedAt;
      results.push({ name, passed: true, durationMs });
      console.log(`  PASS  ${name} (${durationMs}ms)`);
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = redactSecrets(error?.message ?? String(error), [
        runnerSecret,
        learnerA?.accessToken,
        learnerA?.idToken,
        learnerB?.accessToken,
        learnerB?.idToken,
      ]);
      results.push({ name, passed: false, durationMs, error: message });
      console.error(`  FAIL  ${name} (${durationMs}ms)\n        ${message}`);
      throw error;
    }
  }

  console.log(`[sandbox-test] target ${outputs.sandbox_name} (${outputs.api_url})`);

  try {
    // 1. Health, CORS, and 404 handling
    await runCase("API Gateway /health, CORS allowlist, and 404 route", async () => {
      const health = await api.request("/health", { method: "GET" });
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });
      assert.equal(health.headers.get("cache-control"), "no-store");

      const allowedCors = await api.request("/api/v1/query", {
        method: "OPTIONS",
        headers: { origin: outputs.app_url, "access-control-request-method": "POST" },
      });
      assert.ok(allowedCors.status === 200 || allowedCors.status === 204);
      assert.equal(allowedCors.headers.get("access-control-allow-origin"), outputs.app_url);

      const disallowedCors = await api.request("/api/v1/query", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example.invalid", "access-control-request-method": "POST" },
      });
      assert.equal(disallowedCors.headers.get("access-control-allow-origin"), null);

      const missing = await api.request("/api/does-not-exist", { method: "GET" });
      assert.equal(missing.status, 404);
    });

    // 2. Provision two ephemeral Cognito learners for auth & cross-tenant tests
    await runCase("Cognito ephemeral learners authenticate via AdminInitiateAuth", async () => {
      learnerA = await createEphemeralCognitoUser({
        userPoolId: outputs.cognito_user_pool_id,
        clientId: outputs.cognito_client_id,
        region,
        email: `sbx-a-${runId}@example.invalid`,
        name: "Sandbox Learner A",
      });
      learnerB = await createEphemeralCognitoUser({
        userPoolId: outputs.cognito_user_pool_id,
        clientId: outputs.cognito_client_id,
        region,
        email: `sbx-b-${runId}@example.invalid`,
        name: "Sandbox Learner B",
      });
      assert.ok(learnerA.sub && learnerB.sub && learnerA.sub !== learnerB.sub);
    });

    // 3. Auth & security boundaries
    await runCase("Auth boundaries reject missing, forged, ID-only, wrong-secret, and closed routes", async () => {
      const noAuth = await api.rpc("/api/v1/query", "areas:list");
      assert.equal(noAuth.status, 401);

      const forged = await api.rpc("/api/v1/query", "areas:list", {}, { authorization: "Bearer not-a-jwt" });
      assert.equal(forged.status, 401);

      // ID tokens have no OAuth `scope` claim (rejected with 403 by API Gateway's
      // JWT authorization_scopes check, or 401 by the Lambda's token_use=access verifier).
      const idTokenAsBearer = await api.rpc(
        "/api/v1/query",
        "areas:list",
        {},
        { authorization: `Bearer ${learnerA.idToken}` },
      );
      assert.ok(
        idTokenAsBearer.status === 401 || idTokenAsBearer.status === 403,
        `Expected ID token to be rejected with 401/403, got ${idTokenAsBearer.status}`,
      );

      // Hosted mode must not serve browser queries on the ACL runner surface (/api/*).
      const browserOnAcl = await api.rpc("/api/query", "areas:list");
      assert.equal(browserOnAcl.status, 404);

      const wrongRunnerSecret = await api.rpc("/api/query", "sessions:listForDispatcher", {
        runnerSecret: "definitely-wrong-secret",
      });
      assert.ok(
        wrongRunnerSecret.status === 401 || wrongRunnerSecret.status === 403,
        `Expected wrong runnerSecret rejection, got ${wrongRunnerSecret.status}`,
      );

      // Unsigned call to IAM-protected runner route must be denied by API Gateway.
      const unsignedIam = await api.rpc("/api/iam/query", "sessions:listForDispatcher", {});
      assert.equal(unsignedIam.status, 403);
    });

    // 4. User sync & immediate operator grant/revoke via IAM-only admin Lambda
    await runCase("User profile sync and instant operator grant/revoke via admin Lambda", async () => {
      await api.expectSuccess("/api/v1/mutation", "users:syncCurrent", {}, api.learnerHeaders(learnerA));
      await api.expectSuccess("/api/v1/mutation", "users:syncCurrent", {}, api.learnerHeaders(learnerB));

      const viewer = await api.expectSuccess("/api/v1/query", "users:viewer", {}, api.learnerHeaders(learnerA));
      assert.equal(viewer.operator, false);
      assert.equal(viewer.user?.email, learnerA.email);
      assert.equal(viewer.user?.subject, learnerA.sub);

      const deniedListAll = await api.rpc("/api/v1/query", "sessions:listAll", {}, api.learnerHeaders(learnerA));
      assert.equal(deniedListAll.status, 403);

      // grantOperator queries GSI2 (eventually consistent right after syncCurrent).
      const granted = await eventually(() =>
        invokeLambdaJson(outputs.admin_lambda_name, region, {
          action: "grantOperator",
          args: { email: learnerA.email },
        }),
      );
      assert.equal(granted.ok, true);
      assert.equal(granted.operator, true);

      const allowedListAll = await api.expectSuccess("/api/v1/query", "sessions:listAll", {}, api.learnerHeaders(learnerA));
      assert.ok(Array.isArray(allowedListAll));

      const revoked = await invokeLambdaJson(outputs.admin_lambda_name, region, {
        action: "grantOperator",
        args: { email: learnerA.email, revoke: true },
      });
      assert.equal(revoked.ok, true);
      assert.equal(revoked.operator, false);

      const deniedAgain = await api.rpc("/api/v1/query", "sessions:listAll", {}, api.learnerHeaders(learnerA));
      assert.equal(deniedAgain.status, 403);
    });

    // 5. Catalog seed & hosted scenario artifact approval enforcement
    let targetLab;
    await runCase("Catalog queries and hosted scenario artifact approval enforcement", async () => {
      const areas = await api.expectSuccess("/api/v1/query", "areas:list", {}, api.learnerHeaders(learnerA));
      const labs = await api.expectSuccess("/api/v1/query", "labs:list", {}, api.learnerHeaders(learnerA));
      assert.ok(Array.isArray(areas) && areas.length > 0, "Expected seeded areas");
      assert.ok(Array.isArray(labs) && labs.length > 0, "Expected seeded labs");

      targetLab = await api.expectSuccess(
        "/api/v1/query",
        "labs:getBySlug",
        { slug: APPROVED_SCENARIO_SLUG },
        api.learnerHeaders(learnerA),
      );
      assert.ok(targetLab?._id, `Expected ${APPROVED_SCENARIO_SLUG} lab to be seeded`);

      // Unapproved scenario must be rejected before any pod would be scheduled.
      const unapprovedLab = await api.expectSuccess(
        "/api/v1/query",
        "labs:getBySlug",
        { slug: UNAPPROVED_SCENARIO_SLUG },
        api.learnerHeaders(learnerA),
      );
      assert.ok(unapprovedLab?._id, `Expected ${UNAPPROVED_SCENARIO_SLUG} lab to be seeded`);
      const rejected = await api.rpc(
        "/api/v1/mutation",
        "sessions:request",
        { labId: unapprovedLab._id, learnerLabel: "Sandbox Learner A" },
        api.learnerHeaders(learnerA),
      );
      if (allowPreapproved && !process.env.CI && rejected.status === 200 && typeof rejected.json?.value === "string") {
        // Opt-in for local sandboxes where `npm run sandbox:dev` approved all active scenarios.
        const extraSessionId = rejected.json.value;
        let extraCleaned = false;
        try {
          await api.expectSuccess(
            "/api/v1/mutation",
            "sessions:stop",
            { sessionId: extraSessionId, reason: "Cleanup already-approved local check" },
            api.learnerHeaders(learnerA),
          );
          await api.expectSuccess("/api/mutation", "sessions:markCleaned", {
            runnerSecret,
            sessionId: extraSessionId,
            summary: "Cleaned after local already-approved check",
          });
          extraCleaned = true;
        } finally {
          if (!extraCleaned) {
            await api
              .rpc(
                "/api/v1/mutation",
                "sessions:stop",
                { sessionId: extraSessionId, reason: "Cleanup already-approved local check (fallback)" },
                api.learnerHeaders(learnerA),
              )
              .catch(() => {});
            await api
              .rpc("/api/mutation", "sessions:markCleaned", {
                runnerSecret,
                sessionId: extraSessionId,
                summary: "Cleaned in finally block after local already-approved check",
              })
              .catch(() => {});
          }
        }
        console.log(`        (note: ${UNAPPROVED_SCENARIO_SLUG} was already approved locally; allowed via --allow-preapproved)`);
      } else {
        assert.ok(
          rejected.status === 400 || rejected.status === 409,
          `Expected unapproved scenario request to fail with 400/409, got ${rejected.status}: ${rejected.text}`,
        );
        assert.match(rejected.text, /not approved/i);
      }

      // Approve first-commit via admin Lambda and confirm idempotency.
      const { scenarios } = await loadCatalog();
      const scenario = scenarios.find((s) => s.manifest.slug === APPROVED_SCENARIO_SLUG);
      assert.ok(scenario, `Scenario ${APPROVED_SCENARIO_SLUG} missing from local catalog`);
      const { approval } = await describeArtifact(scenario);

      const firstApproval = await invokeLambdaJson(outputs.admin_lambda_name, region, {
        action: "approveArtifact",
        args: approval,
      });
      assert.equal(firstApproval.ok, true);
      assert.ok(firstApproval.approvalId);

      const secondApproval = await invokeLambdaJson(outputs.admin_lambda_name, region, {
        action: "approveArtifact",
        args: approval,
      });
      assert.equal(secondApproval.approvalId, firstApproval.approvalId);
    });

    // 6. Real-time AppSync Events WebSocket auth & CDC subscription setup
    let ownerSessionSub;
    let runnerSub;
    await runCase("AppSync Events WebSocket authorizes own channels and denies other learners/operators", async () => {
      appSyncClient = openAppSyncEventsClient({
        realtimeDomain: outputs.appsync_events_realtime_domain,
        httpDomain: outputs.appsync_events_http_domain,
        accessToken: learnerA.accessToken,
      });
      await appSyncClient.connected;

      ownerSessionSub = await appSyncClient.subscribe(`/default/owner/${learnerA.sub}/sessions`);
      assert.equal(ownerSessionSub.ok, true, `Expected own session channel subscribe_success: ${JSON.stringify(ownerSessionSub.frame)}`);

      runnerSub = await appSyncClient.subscribe("/default/public/runners");
      assert.equal(runnerSub.ok, true, `Expected public runners channel subscribe_success: ${JSON.stringify(runnerSub.frame)}`);

      const otherOwnerSub = await appSyncClient.subscribe(`/default/owner/${learnerB.sub}/sessions`);
      assert.equal(otherOwnerSub.ok, false, "Expected cross-learner owner channel subscription to be refused");

      const operatorSub = await appSyncClient.subscribe("/default/operators/sessions");
      assert.equal(operatorSub.ok, false, "Expected non-operator subscription to /default/operators/sessions to be refused");
    });

    // 7. Runner ACL (Secrets Manager), full session lifecycle, workspace grants, step recording, and CDC delivery
    await runCase("Full session, runner ACL, workspace access, step recording, and DynamoDB->AppSync CDC lifecycle", async () => {
      const runnerId = `sbx-runner-${runId}`;
      const leaseName = `sbx-lease-${runId}`;

      // Heartbeat & CDC delivery on /default/public/runners (awaited immediately to avoid floating promises)
      const hb = await api.expectSuccess("/api/mutation", "runners:heartbeat", {
        runnerSecret,
        runner: "kubernetes",
        runnerId,
        pollMs: 3000,
        hostname: "sandbox-integration-test",
      });
      assert.equal(hb, runnerId);

      const runnerFrame = await appSyncClient.waitForData(
        (rec) => rec.id === runnerSub.id && rec.payloads.some((p) => p.kind === "runners" && p.runnerId === runnerId),
      );
      assert.ok(runnerFrame.payloads.length > 0);

      const latestRunner = await api.expectSuccess(
        "/api/v1/query",
        "runners:latest",
        { runner: "kubernetes" },
        api.learnerHeaders(learnerA),
      );
      assert.ok(latestRunner && typeof latestRunner.lastSeenAt === "number");

      // Lease mutual exclusion in DynamoDB
      assert.equal(
        await api.expectSuccess("/api/mutation", "runners:acquireLease", {
          runnerSecret,
          name: leaseName,
          holder: `${runnerId}-1`,
          ttlMs: 30_000,
        }),
        true,
      );
      assert.equal(
        await api.expectSuccess("/api/mutation", "runners:acquireLease", {
          runnerSecret,
          name: leaseName,
          holder: `${runnerId}-2`,
          ttlMs: 30_000,
        }),
        false,
      );

      // Session request + atomic owner lock + cross-learner isolation
      createdSessionId = await api.expectSuccess(
        "/api/v1/mutation",
        "sessions:request",
        { labId: targetLab._id, learnerLabel: "Sandbox Learner A", ttlSeconds: 300 },
        api.learnerHeaders(learnerA),
      );
      assert.ok(typeof createdSessionId === "string" && createdSessionId.length > 0);

      // Second concurrent session for learnerA must fail with 409 Conflict
      const duplicate = await api.rpc(
        "/api/v1/mutation",
        "sessions:request",
        { labId: targetLab._id, learnerLabel: "Sandbox Learner A" },
        api.learnerHeaders(learnerA),
      );
      assert.equal(duplicate.status, 409);

      // learnerB must not be able to read learnerA's session (requireSessionOwner
      // intentionally returns 404 NOT_FOUND to avoid session-existence enumeration).
      const crossTenantRead = await api.rpc(
        "/api/v1/query",
        "sessions:getWithEvents",
        { sessionId: createdSessionId },
        api.learnerHeaders(learnerB),
      );
      assert.equal(crossTenantRead.status, 404);
      assert.equal(crossTenantRead.json?.code, "NOT_FOUND");

      // Dispatcher startup handshake (GSI2 work queue is eventually consistent).
      await eventually(async () => {
        const work = await api.expectSuccess("/api/query", "sessions:listForDispatcher", { runnerSecret });
        assert.ok(
          work.startable.some((entry) => entry.session._id === createdSessionId),
          "Expected newly requested session in listForDispatcher.startable",
        );
      });

      assert.equal(
        await api.expectSuccess("/api/mutation", "sessions:markStarting", { runnerSecret, sessionId: createdSessionId }),
        true,
      );

      const { token: sessionToken } = await api.expectSuccess("/api/mutation", "sessions:issueAgentToken", {
        runnerSecret,
        sessionId: createdSessionId,
      });
      assert.match(sessionToken, /^[0-9a-f]{64}$/);

      const routeId = randomBytes(12).toString("hex");
      const podIp = "10.0.1.42";
      assert.equal(
        await api.expectSuccess("/api/mutation", "sessions:updateRunnerMetadata", {
          runnerSecret,
          sessionId: createdSessionId,
          routeId,
          podName: `llp-sbx-pod-${runId}`,
          podIp,
          agentPort: 7000,
        }),
        true,
      );

      const workspaceUrl = `https://ws-${routeId}.sandbox.local`;
      assert.equal(
        await api.expectSuccess("/api/mutation", "sessions:markRunning", {
          runnerSecret,
          sessionId: createdSessionId,
          workspaceUrl,
        }),
        true,
      );

      // Browser view must never leak internal podIp or agentTokenHash (ADR 0003/0008)
      const detail = await api.expectSuccess(
        "/api/v1/query",
        "sessions:getWithEvents",
        { sessionId: createdSessionId },
        api.learnerHeaders(learnerA),
      );
      assert.equal(detail.session.status, "running");
      assert.equal("podIp" in detail.session, false, "Browser session DTO must never expose podIp");
      assert.equal("agentTokenHash" in detail.session, false, "Browser session DTO must never expose agentTokenHash");

      // Workspace bootstrap & one-time consumption + grant verification + route resolution
      const bootstrap = await api.expectSuccess(
        "/api/v1/mutation",
        "workspaceAccess:issueBootstrap",
        { sessionId: createdSessionId },
        api.learnerHeaders(learnerA),
      );
      assert.equal(bootstrap.routeId, routeId);
      assert.ok(bootstrap.codes.workspace);

      const consumed = await api.expectSuccess("/api/mutation", "workspaceAccess:consumeBootstrap", {
        runnerSecret,
        code: bootstrap.codes.workspace,
        routeId,
        scope: "workspace",
      });
      assert.equal(consumed.ok, true);
      assert.ok(consumed.grantId && consumed.verifier);

      // Re-using the one-time code must fail
      const replay = await api.expectSuccess("/api/mutation", "workspaceAccess:consumeBootstrap", {
        runnerSecret,
        code: bootstrap.codes.workspace,
        routeId,
        scope: "workspace",
      });
      assert.equal(replay.ok, false);
      assert.equal(replay.reason, "consumed");

      const grantOk = await api.expectSuccess("/api/query", "workspaceAccess:checkGrant", {
        runnerSecret,
        grantId: consumed.grantId,
        verifier: consumed.verifier,
        routeId,
        scope: "workspace",
      });
      assert.equal(grantOk.ok, true);

      const route = await api.expectSuccess("/api/query", "workspaceAccess:resolveRoute", {
        runnerSecret,
        routeId,
      });
      assert.equal(route.usable, true);
      assert.equal(route.podIp, podIp);
      assert.equal(route.agentPort, 7000);

      // Session agent step recording (authenticates with sessionToken, rejects bogus tokens)
      const badStep = await api.rpc("/api/mutation", "steps:recordStepResult", {
        sessionToken: "0".repeat(64),
        sessionId: createdSessionId,
        stepIndex: 1,
        passed: true,
        output: "forged",
      });
      assert.ok(badStep.status === 401 || badStep.status === 403);

      await api.expectSuccess("/api/mutation", "steps:recordStepResult", {
        sessionToken,
        sessionId: createdSessionId,
        stepIndex: 1,
        passed: true,
        output: "sandbox step 1 passed",
        idempotencyKey: `sbx-${runId}-step1`,
      });

      const steps = await api.expectSuccess(
        "/api/v1/query",
        "steps:listForSession",
        { sessionId: createdSessionId },
        api.learnerHeaders(learnerA),
      );
      assert.ok(steps.results.some((r) => r.stepIndex === 1 && r.status === "passed"));

      // Stop session -> checkGrant immediately rejects via grant revocation and
      // session-status enforcement ("stopping") -> markCleaned releases owner lock.
      await api.expectSuccess(
        "/api/v1/mutation",
        "sessions:stop",
        { sessionId: createdSessionId, reason: "Sandbox integration test complete" },
        api.learnerHeaders(learnerA),
      );

      const grantAfterStop = await api.expectSuccess("/api/query", "workspaceAccess:checkGrant", {
        runnerSecret,
        grantId: consumed.grantId,
        verifier: consumed.verifier,
        routeId,
        scope: "workspace",
      });
      assert.equal(grantAfterStop.ok, false);
      assert.ok(
        grantAfterStop.reason === "revoked" || grantAfterStop.reason === "session-not-usable",
        `Expected grant rejection after stop to be revoked or session-not-usable, got ${JSON.stringify(grantAfterStop)}`,
      );

      await api.expectSuccess("/api/mutation", "sessions:markCleaned", {
        runnerSecret,
        sessionId: createdSessionId,
        summary: "Cleaned by sandbox integration test",
      });
      sessionCleaned = true;

      // Verify DynamoDB Streams -> streamPublisher -> AppSync Events CDC delivered
      // a sanitized invalidation specifically for createdSessionId (checks buffered frames first).
      const sessionFrame = await appSyncClient.waitForData(
        (rec) =>
          rec.id === ownerSessionSub.id &&
          rec.payloads.some((p) => p.kind === "sessions" && p.sessionId === createdSessionId),
      );
      assert.ok(sessionFrame.payloads.length > 0);
      for (const payload of sessionFrame.payloads) {
        assert.equal("podIp" in payload, false, "CDC invalidation must never carry podIp");
        assert.equal("agentTokenHash" in payload, false, "CDC invalidation must never carry agentTokenHash");
      }
    });

    // 8. EventBridge sweep Lambda invocation
    await runCase("Sweep Lambda executes cleanly with zero session failures", async () => {
      const sweepResult = await invokeLambdaJson(outputs.lambda_function_names.sweep, region, {});
      assert.equal(typeof sweepResult?.failed, "number");
      assert.equal(sweepResult.failed, 0, `Sweep reported failures: ${JSON.stringify(sweepResult)}`);
    });

    // 9. SQS DLQs remain empty
    await runCase("Stream publisher and sweep SQS DLQs contain zero messages", async () => {
      for (const [label, queueUrl] of [
        ["stream-publisher-dlq", outputs.stream_dlq_url],
        ["sweep-dlq", outputs.sweep_dlq_url],
      ]) {
        const { stdout } = await runAws([
          "sqs", "get-queue-attributes",
          "--queue-url", queueUrl,
          "--attribute-names", "ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible",
          "--region", region,
          "--output", "json",
        ]);
        const attrs = JSON.parse(stdout).Attributes ?? {};
        const visible = Number(attrs.ApproximateNumberOfMessages ?? 0);
        const inflight = Number(attrs.ApproximateNumberOfMessagesNotVisible ?? 0);
        assert.equal(visible + inflight, 0, `${label} has ${visible} visible and ${inflight} in-flight messages`);
      }
    });
  } finally {
    if (appSyncClient) appSyncClient.close();

    // Best-effort cleanup of test session and ephemeral Cognito users
    if (createdSessionId && !sessionCleaned && learnerA) {
      await api
        .rpc("/api/v1/mutation", "sessions:stop", { sessionId: createdSessionId, reason: "Test cleanup" }, api.learnerHeaders(learnerA))
        .catch(() => {});
      await api
        .rpc("/api/mutation", "sessions:markCleaned", {
          runnerSecret,
          sessionId: createdSessionId,
          summary: "Cleaned in finally block",
        })
        .catch(() => {});
    }

    if (learnerA) {
      await deleteCognitoUser({ userPoolId: outputs.cognito_user_pool_id, region, email: learnerA.email }).catch(() => {});
    }
    if (learnerB) {
      await deleteCognitoUser({ userPoolId: outputs.cognito_user_pool_id, region, email: learnerB.email }).catch(() => {});
    }

    if (process.env.GITHUB_STEP_SUMMARY && results.length > 0) {
      const passedCount = results.filter((r) => r.passed).length;
      const rows = results.map((r) => `| ${r.passed ? "PASS" : "FAIL"} | ${r.name} | ${r.durationMs}ms |`);
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        [
          "",
          `### Sandbox Integration Tests: ${formatMarkdownCodeCell(outputs.sandbox_name)} (${passedCount}/${results.length} passed)`,
          "",
          "| Status | Check | Duration |",
          "| --- | --- | --- |",
          ...rows,
          "",
        ].join("\n"),
      ).catch(() => {});
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`[sandbox-test] ${passedCount}/${results.length} integration checks passed on ${outputs.sandbox_name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cli = parseTestCliArgs(process.argv.slice(2));
    const outputs = await resolveOutputs(cli);
    await runSuite(outputs, { allowPreapproved: cli.allowPreapproved });
  } catch (error) {
    console.error(`[sandbox-test] FAILED: ${error.message ?? error}`);
    process.exitCode = 1;
  }
}
