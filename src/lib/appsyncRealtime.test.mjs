import assert from "node:assert/strict";
import test from "node:test";
import { connectAppSyncEvents, eventKinds } from "./appsyncRealtime.ts";

const CHANNELS = ["/default/owner/ada/sessions", "/default/owner/ada/steps"];

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [];
  const statuses = [];
  const kinds = [];
  const disconnect = connectAppSyncEvents({
    realtimeUrl: "realtime.example.test",
    httpDomain: "http.example.test",
    accessToken: "token",
    channels: CHANNELS,
    onKinds: (changed) => kinds.push(...changed),
    onStatus: (connected) => statuses.push(connected),
    random: () => 1,
    createSocket: (url, protocols) => {
      const socket = { url, protocols, sent: [], closed: false, send: (text) => socket.sent.push(JSON.parse(text)), close: () => { socket.closed = true; } };
      sockets.push(socket);
      return socket;
    },
  });
  const receive = (frame, socket = sockets.at(-1)) => socket.onmessage({ data: JSON.stringify(frame) });
  const subscribed = () => {
    sockets.at(-1).onopen();
    receive({ type: "connection_ack", connectionTimeoutMs: 300_000 });
    CHANNELS.forEach((_, index) => receive({ type: "subscribe_success", id: `sub-${index}` }));
  };
  return { sockets, statuses, kinds, disconnect, receive, subscribed, tick: (ms) => t.mock.timers.tick(ms) };
}

test("connected means every subscription was accepted, not just the socket", (t) => {
  const { sockets, statuses, receive } = setup(t);
  const [socket] = sockets;
  assert.equal(socket.url, "wss://realtime.example.test/event/realtime");
  socket.onopen();
  assert.deepEqual(socket.sent, [{ type: "connection_init" }]);
  receive({ type: "connection_ack" });
  assert.deepEqual(socket.sent.slice(1).map(({ type, channel }) => [type, channel]), CHANNELS.map((channel) => ["subscribe", channel]));
  receive({ type: "subscribe_success", id: "sub-0" });
  assert.deepEqual(statuses, []);
  receive({ type: "subscribe_success", id: "sub-1" });
  assert.deepEqual(statuses, [true]);
});

test("a refused subscription leaves the caller polling, while the others still deliver", (t) => {
  t.mock.method(console, "warn", () => undefined);
  const { sockets, statuses, kinds, receive } = setup(t);
  sockets[0].onopen();
  receive({ type: "connection_ack" });
  receive({ type: "subscribe_error", id: "sub-0", errors: [{ errorType: "Unauthorized" }] });
  receive({ type: "subscribe_success", id: "sub-1" });
  assert.deepEqual(statuses, []);
  receive({ type: "data", id: "sub-1", event: ['{"kind":"steps"}'] });
  assert.deepEqual(kinds, ["steps"]);
});

test("silence past the keep-alive timeout reconnects; keep-alives prevent it", (t) => {
  const { sockets, statuses, receive, subscribed, tick } = setup(t);
  subscribed();
  tick(200_000);
  receive({ type: "ka" });
  tick(200_000);
  assert.equal(sockets.length, 1);
  tick(100_000);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(statuses, [true, false]);
  tick(1_000);
  assert.equal(sockets.length, 2);
});

test("a handshake that never finishes is given up", (t) => {
  const { sockets, receive, tick } = setup(t);
  sockets[0].onopen();
  receive({ type: "connection_ack" });
  tick(10_000);
  assert.equal(sockets[0].closed, true, "the subscriptions were never answered");
  tick(1_000);
  assert.equal(sockets.length, 2);
});

test("reconnects back off up to a limit and start over after a working connection", (t) => {
  const { sockets, subscribed, tick } = setup(t);
  const reconnectsAfter = (ms) => {
    const before = sockets.length;
    sockets.at(-1).onclose();
    tick(ms - 1);
    assert.equal(sockets.length, before, `not before ${ms} ms`);
    tick(1);
    assert.equal(sockets.length, before + 1, `after ${ms} ms`);
  };
  for (const ms of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) reconnectsAfter(ms);
  subscribed();
  reconnectsAfter(1_000);
});

test("disconnecting closes the socket and stops reconnecting", (t) => {
  const { sockets, disconnect, tick } = setup(t);
  sockets[0].onclose();
  disconnect();
  tick(60_000);
  assert.equal(sockets.length, 1);
});

test("eventKinds reads batches, single events and ignores the rest", () => {
  assert.deepEqual(eventKinds(['{"kind":"sessions"}', '{"kind":"steps"}', '{"kind":"steps"}']), ["sessions", "steps"]);
  assert.deepEqual(eventKinds('{"kind":"runners"}'), ["runners"]);
  assert.deepEqual(eventKinds(["{broken", "null", '{"other":1}', undefined]), []);
});
