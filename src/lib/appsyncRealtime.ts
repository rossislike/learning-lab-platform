// AWS AppSync Events WebSocket client, reduced to what the dashboard needs:
// subscribe to a fixed set of channels and report which kinds of data changed.
//
// `onStatus(true)` is only reported while every channel is subscribed and the
// server keeps the connection alive. Until then the caller must keep polling.
//
// No React, so `node --test` can load it (src/lib/appsyncRealtime.test.mjs).

import { backoffMs } from "./apiError.ts";

/** How long the server may take to acknowledge the connection and the subscriptions. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** The server's own default for `connectionTimeoutMs`; it sends `ka` every minute. */
const KEEP_ALIVE_TIMEOUT_MS = 300_000;

type Socket = Pick<WebSocket, "send" | "close" | "onopen" | "onmessage" | "onclose">;

type Frame = {
  type?: string;
  id?: string;
  connectionTimeoutMs?: number;
  event?: unknown;
  errors?: unknown;
};

type Options = {
  /** Host or `wss://` URL of the realtime endpoint. */
  realtimeUrl: string;
  httpDomain: string;
  accessToken: string;
  channels: readonly string[];
  onKinds: (kinds: string[]) => void;
  onStatus: (connected: boolean) => void;
  createSocket?: (url: string, protocols: string[]) => Socket;
  random?: () => number;
};

function base64Url(value: object): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** The distinct `kind`s of a data frame, whose `event` is a list of JSON strings (or a single one). */
export function eventKinds(event: unknown): string[] {
  const kinds = new Set<string>();
  for (const item of Array.isArray(event) ? event : [event]) {
    try {
      const payload = (typeof item === "string" ? JSON.parse(item) : item) as { kind?: unknown } | null;
      if (typeof payload?.kind === "string") kinds.add(payload.kind);
    } catch {
      // Not one of our events.
    }
  }
  return [...kinds];
}

/** Connects and keeps reconnecting until the returned function is called. */
export function connectAppSyncEvents({
  realtimeUrl,
  httpDomain,
  accessToken,
  channels,
  onKinds,
  onStatus,
  createSocket = (url, protocols) => new WebSocket(url, protocols),
  random,
}: Options): () => void {
  const authorization = { host: httpDomain, Authorization: accessToken };
  const url = `${/^wss?:/.test(realtimeUrl) ? realtimeUrl : `wss://${realtimeUrl}`}/event/realtime`;

  let stopped = false;
  let failures = 0;
  let socket: Socket | null = null;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;

  function detach() {
    clearTimeout(watchdog);
    if (!socket) return;
    const old = socket;
    socket = null;
    old.onopen = old.onmessage = old.onclose = null;
    old.close();
  }

  /** Does not wait for `onclose`: on a dead network it can take minutes. */
  function lost() {
    detach();
    if (stopped) return;
    onStatus(false);
    reconnect = setTimeout(connect, backoffMs(failures, { random }));
    failures += 1;
  }

  function expectWithin(ms: number) {
    clearTimeout(watchdog);
    watchdog = setTimeout(lost, ms);
  }

  function connect() {
    const current = createSocket(url, ["aws-appsync-event-ws", `header-${base64Url(authorization)}`]);
    socket = current;
    const pending = new Map(channels.map((channel, index) => [`sub-${index}`, channel]));
    let refused = false;
    let acknowledged = false;
    let keepAliveMs = KEEP_ALIVE_TIMEOUT_MS;
    expectWithin(HANDSHAKE_TIMEOUT_MS);

    function settleSubscription(id: string | undefined) {
      if (!id || !pending.delete(id) || pending.size > 0) return;
      failures = 0;
      expectWithin(keepAliveMs);
      if (!refused) onStatus(true);
    }

    current.onopen = () => current.send(JSON.stringify({ type: "connection_init" }));
    current.onclose = lost;
    current.onmessage = (message) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(message.data)) as Frame;
      } catch {
        return;
      }
      // Any frame shows that the connection is alive.
      if (acknowledged && pending.size === 0) expectWithin(keepAliveMs);

      switch (frame.type) {
        case "connection_ack":
          acknowledged = true;
          if (typeof frame.connectionTimeoutMs === "number") keepAliveMs = frame.connectionTimeoutMs;
          expectWithin(HANDSHAKE_TIMEOUT_MS);
          for (const [id, channel] of pending) {
            current.send(JSON.stringify({ type: "subscribe", id, channel, authorization }));
          }
          break;
        case "subscribe_success":
          settleSubscription(frame.id);
          break;
        case "subscribe_error":
          // Asking again would be refused again; the other channels stay useful.
          refused = true;
          console.warn("[learning-lab] realtime subscription refused; polling instead", pending.get(frame.id ?? ""), frame.errors);
          settleSubscription(frame.id);
          break;
        case "data":
          onKinds(eventKinds(frame.event));
          break;
        case "connection_error":
          lost();
          break;
      }
    };
  }

  connect();
  return () => {
    stopped = true;
    clearTimeout(reconnect);
    detach();
  };
}
