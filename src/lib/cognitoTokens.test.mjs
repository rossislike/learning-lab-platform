import assert from "node:assert/strict";
import test from "node:test";
import {
  isSessionEnded,
  refreshUntilSettled,
  requestTokens,
  revokeRefreshToken,
  settleWithin,
  TokenError,
} from "./cognitoTokens.ts";

const DOMAIN = "https://auth.example.test";
const answer = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
const tokens = { accessToken: "a", expiresAt: 1 };

test("requestTokens maps the response, and reports the OAuth error code and status", async () => {
  const bundle = await requestTokens(DOMAIN, {}, answer(200, { access_token: "a", refresh_token: "r", expires_in: 300 }));
  assert.equal(bundle.accessToken, "a");
  assert.equal(bundle.refreshToken, "r");
  assert.ok(bundle.expiresAt > Date.now() + 290_000);
  await assert.rejects(requestTokens(DOMAIN, {}, answer(400, { error: "invalid_grant" })), {
    name: "TokenError", status: 400, code: "invalid_grant",
  });
});

test("only a refused refresh token ends the session", () => {
  assert.equal(isSessionEnded(new TokenError("x", 400, "invalid_grant")), true);
  assert.equal(isSessionEnded(new TokenError("x", 401)), true);
  for (const error of [new TypeError("Failed to fetch"), new TokenError("x", 429), new TokenError("x", 503)]) {
    assert.equal(isSessionEnded(error), false);
  }
});

test("a refresh survives the network, throttling and server errors with growing pauses", async () => {
  const failures = [new TypeError("offline"), new TokenError("x", 429), new TokenError("x", 503)];
  const pauses = [];
  const refresh = async () => {
    if (failures.length > 0) throw failures.shift();
    return tokens;
  };
  const result = await refreshUntilSettled(refresh, new AbortController().signal, async (ms) => void pauses.push(ms));
  assert.equal(result, tokens);
  assert.equal(pauses.length, 3);
  assert.ok(pauses[2] > pauses[0]);
});

test("a refused refresh is not repeated", async () => {
  let calls = 0;
  const refresh = async () => {
    calls += 1;
    throw new TokenError("x", 400, "invalid_grant");
  };
  await assert.rejects(refreshUntilSettled(refresh, new AbortController().signal), { code: "invalid_grant" });
  assert.equal(calls, 1);
});

test("a refresh in flight during the sign-out yields nothing, whether it works or fails", async () => {
  for (const settle of [async () => tokens, async () => { throw new TokenError("x", 400, "invalid_grant"); }]) {
    const signOut = new AbortController();
    const refresh = async () => {
      signOut.abort();
      return await settle();
    };
    assert.equal(await refreshUntilSettled(refresh, signOut.signal), null);
  }
});

test("revocation posts the refresh token in the body and never rejects", async () => {
  const requests = [];
  await revokeRefreshToken(DOMAIN, "client", "r t", async (url, init) => void requests.push({ url, ...init }));
  assert.equal(requests[0].url, `${DOMAIN}/oauth2/revoke`);
  assert.equal(requests[0].body, "token=r+t&client_id=client");
  await revokeRefreshToken(DOMAIN, "client", "r", async () => { throw new TypeError("offline"); });
});

test("settleWithin waits for failures too, but not forever", async () => {
  const never = new Promise(() => {});
  await settleWithin(1, [Promise.reject(new Error("x")), never]);
  let slept = false;
  await settleWithin(1, [Promise.resolve()], () => new Promise(() => { slept = true; }));
  assert.equal(slept, true);
});
