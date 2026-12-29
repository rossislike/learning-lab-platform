import assert from "node:assert/strict";
import test from "node:test";
import {
  createEphemeralCognitoUser,
  decodeJwtPayload,
  encodeAppSyncHeader,
  openAppSyncEventsClient,
  parseAppSyncEventPayloads,
  parseOutputsPayload,
  parseTestCliArgs,
  readRunnerSecret,
} from "./sandbox-integration-test.mjs";

const flatSampleOutputs = {
  sandbox_name: "llp-sbx-test-123456",
  aws_region: "us-east-2",
  app_url: "https://llp-sbx-test-123456.sandbox.local",
  api_url: "https://abc123.execute-api.us-east-2.amazonaws.com",
  cognito_user_pool_id: "us-east-2_TestPool",
  cognito_client_id: "client123",
  cognito_domain: "https://llp-sbx-test-123456-442359104502.auth.us-east-2.amazoncognito.com",
  appsync_events_http_domain: "abc.appsync-api.us-east-2.amazonaws.com",
  appsync_events_realtime_domain: "abc.appsync-realtime-api.us-east-2.amazonaws.com",
  dynamodb_table_name: "llp-sbx-test-123456-control-plane",
  runner_secret_arn: "arn:aws:secretsmanager:us-east-2:442359104502:secret:llp-sbx-test-123456/runner-shared-secret-xyz",
  admin_lambda_name: "llp-sbx-test-123456-control-plane-admin",
  lambda_function_names: {
    api: "llp-sbx-test-123456-control-plane-api",
    sweep: "llp-sbx-test-123456-control-plane-sweep",
    streamPublisher: "llp-sbx-test-123456-control-plane-stream-publisher",
    admin: "llp-sbx-test-123456-control-plane-admin",
  },
  stream_dlq_url: "https://sqs.us-east-2.amazonaws.com/442359104502/llp-sbx-test-123456-stream-publisher-dlq",
  sweep_dlq_url: "https://sqs.us-east-2.amazonaws.com/442359104502/llp-sbx-test-123456-sweep-dlq",
};

class FakeWebSocket {
  static instances = [];

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.closed = true;
    this.emit("close", {});
  }
}

test("decodeJwtPayload decodes base64url JWT claims", () => {
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "user-123", scope: "openid" })).toString("base64url");
  const decoded = decodeJwtPayload(`${header}.${payload}.sig`);
  assert.deepEqual(decoded, { sub: "user-123", scope: "openid" });
  assert.throws(() => decodeJwtPayload("not-a-jwt"), /3-part JWT/);
});

test("encodeAppSyncHeader produces unpadded base64url JSON", () => {
  const encoded = encodeAppSyncHeader({ host: "abc.appsync-api.us-east-2.amazonaws.com", Authorization: "tok" });
  assert.doesNotMatch(encoded, /[+/=]/);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")), {
    host: "abc.appsync-api.us-east-2.amazonaws.com",
    Authorization: "tok",
  });
});

test("parseAppSyncEventPayloads handles JSON strings, arrays, and ignores malformed frames", () => {
  assert.deepEqual(
    parseAppSyncEventPayloads([JSON.stringify({ kind: "sessions", sessionId: "s1" }), "not-json", { kind: "runners" }]),
    [{ kind: "sessions", sessionId: "s1" }, { kind: "runners" }],
  );
  assert.deepEqual(parseAppSyncEventPayloads(JSON.stringify({ kind: "catalog" })), [{ kind: "catalog" }]);
});

test("parseTestCliArgs parses flags, env override, and rejects missing flag values", () => {
  assert.deepEqual(parseTestCliArgs(["--branch", "feat/x", "--outputs", "build/out.json"], {}), {
    branch: "feat/x",
    sandboxOverride: undefined,
    outputsPath: "build/out.json",
  });
  assert.deepEqual(parseTestCliArgs([], { SANDBOX_NAME_OVERRIDE: "custom-1" }), {
    branch: undefined,
    sandboxOverride: "custom-1",
    outputsPath: undefined,
  });
  assert.throws(() => parseTestCliArgs(["--unknown"], {}), /unknown argument/);
  assert.throws(() => parseTestCliArgs(["--branch"], {}), /--branch requires a value/);
  assert.throws(() => parseTestCliArgs(["--sandbox", "--outputs", "a.json"], {}), /--sandbox requires a value/);
  assert.throws(() => parseTestCliArgs(["--outputs"], {}), /--outputs requires a value/);
});

test("parseOutputsPayload validates both Terraform JSON and flattened outputs.json shapes", () => {
  const terraformShape = Object.fromEntries(Object.entries(flatSampleOutputs).map(([k, v]) => [k, { value: v }]));
  assert.equal(parseOutputsPayload(terraformShape).sandbox_name, "llp-sbx-test-123456");
  assert.equal(parseOutputsPayload(flatSampleOutputs).sandbox_name, "llp-sbx-test-123456");

  const { api_url, ...missingKey } = flatSampleOutputs;
  void api_url;
  assert.throws(() => parseOutputsPayload(missingKey), /missing: api_url/);
});

test("readRunnerSecret prefers Secrets Manager over env var when runner_secret_arn is set", async () => {
  const calls = [];
  const exec = async (args) => {
    calls.push(args[1]);
    return { code: 0, stdout: JSON.stringify({ runnerSharedSecret: "secret-from-aws-sm-12345678" }), stderr: "" };
  };
  const secret = await readRunnerSecret(flatSampleOutputs, exec, { RUNNER_SHARED_SECRET: "stale-env-secret" });
  assert.equal(secret, "secret-from-aws-sm-12345678");
  assert.deepEqual(calls, ["get-secret-value"]);

  const fallback = await readRunnerSecret({}, exec, { RUNNER_SHARED_SECRET: "env-fallback-secret" });
  assert.equal(fallback, "env-fallback-secret");
});

test("createEphemeralCognitoUser cleans up partially created user if password or auth fails", async () => {
  const calls = [];
  const exec = async (args) => {
    calls.push(args[1]);
    if (args[1] === "admin-set-user-password") {
      throw new Error("Simulated password failure");
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };

  await assert.rejects(
    createEphemeralCognitoUser(
      {
        userPoolId: "us-east-2_TestPool",
        clientId: "client123",
        region: "us-east-2",
        email: "partial@example.invalid",
        name: "Partial User",
      },
      exec,
    ),
    /Simulated password failure/,
  );
  assert.deepEqual(calls, ["admin-create-user", "admin-set-user-password", "admin-delete-user"]);
});

test("openAppSyncEventsClient rejects connected if socket closes before connection_ack", async () => {
  FakeWebSocket.instances = [];
  const client = openAppSyncEventsClient({
    realtimeDomain: "abc.appsync-realtime-api.us-east-2.amazonaws.com",
    httpDomain: "abc.appsync-api.us-east-2.amazonaws.com",
    accessToken: "tok",
    WebSocketImpl: FakeWebSocket,
    handshakeTimeoutMs: 5_000,
  });
  const ws = FakeWebSocket.instances[0];
  ws.emit("close", {});
  await assert.rejects(client.connected, /socket closed/i);
});

test("openAppSyncEventsClient settles buffered data and rejects pending waiters on close", async () => {
  FakeWebSocket.instances = [];
  const client = openAppSyncEventsClient({
    realtimeDomain: "abc.appsync-realtime-api.us-east-2.amazonaws.com",
    httpDomain: "abc.appsync-api.us-east-2.amazonaws.com",
    accessToken: "tok",
    WebSocketImpl: FakeWebSocket,
    handshakeTimeoutMs: 5_000,
  });
  const ws = FakeWebSocket.instances[0];
  ws.emit("open", {});
  assert.deepEqual(ws.sent[0], { type: "connection_init" });
  ws.emit("message", { data: JSON.stringify({ type: "connection_ack" }) });
  await client.connected;

  const subPromise = client.subscribe("/default/owner/u1/sessions");
  await Promise.resolve();
  const subFrame = ws.sent[1];
  assert.equal(subFrame.type, "subscribe");
  ws.emit("message", { data: JSON.stringify({ type: "subscribe_success", id: subFrame.id }) });
  const sub = await subPromise;
  assert.equal(sub.ok, true);

  // Event arrives BEFORE waitForData is called -> buffered lookup resolves immediately
  ws.emit("message", {
    data: JSON.stringify({
      type: "data",
      id: sub.id,
      event: JSON.stringify({ kind: "sessions", sessionId: "sess-1" }),
    }),
  });
  const buffered = await client.waitForData(
    (rec) => rec.id === sub.id && rec.payloads.some((p) => p.kind === "sessions" && p.sessionId === "sess-1"),
    5_000,
  );
  assert.equal(buffered.payloads[0].sessionId, "sess-1");

  // Pending waitForData rejects immediately on client.close() without waiting for timeout
  const pending = client.waitForData(
    (rec) => rec.id === sub.id && rec.payloads.some((p) => p.sessionId === "never-arrives"),
    60_000,
  );
  client.close();
  await assert.rejects(pending, /socket closed/i);

  // Subsequent waitForData after close rejects immediately for unmatched events
  await assert.rejects(
    client.waitForData((rec) => rec.payloads.some((p) => p.sessionId === "missing"), 60_000),
    /socket closed/i,
  );
});
