// Browser control-plane provider: RPC transport + real-time invalidations
// via AWS AppSync Events (hosted) or SSE (local dev).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError } from "./apiError";
import { connectAppSyncEvents, eventKinds } from "./appsyncRealtime";
import {
  ControlPlaneContext,
  type ControlPlaneContextValue,
  type Listener,
  type QueryTopic,
} from "./controlPlaneApi";

/** Everything pushed updates may have missed while the connection was down. */
const PUSHED_TOPICS: readonly QueryTopic[] = ["sessions", "steps", "runners", "catalog"];
/** One array, so that the default does not reconnect on every render. */
const NO_GROUPS: readonly string[] = [];

export function ControlPlaneProvider({
  apiUrl,
  accessToken,
  idToken,
  userId,
  userGroups = NO_GROUPS,
  appsyncEventsUrl,
  appsyncHttpDomain,
  children,
}: {
  apiUrl: string;
  accessToken?: string | null;
  idToken?: string | null;
  userId?: string | null;
  userGroups?: readonly string[];
  appsyncEventsUrl?: string;
  appsyncHttpDomain?: string;
  children: ReactNode;
}) {
  const listenersRef = useRef<Map<QueryTopic, Set<Listener>>>(new Map());
  const [realtimeConnected, setRealtimeConnected] = useState(false);

  const authKey = `${userId ?? "anon"}:${Boolean(accessToken)}`;

  const invalidate = useCallback((topics: readonly QueryTopic[]) => {
    for (const topic of topics) {
      const set = listenersRef.current.get(topic);
      if (!set) continue;
      for (const listener of set) listener();
    }
  }, []);

  const subscribe = useCallback((topic: QueryTopic, listener: Listener) => {
    let set = listenersRef.current.get(topic);
    if (!set) {
      set = new Set();
      listenersRef.current.set(topic, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }, []);

  const call = useCallback(
    async <Result,>(kind: "query" | "mutation", path: string, args: unknown): Promise<Result> => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (accessToken) headers.authorization = `Bearer ${accessToken}`;
      if (idToken && path === "users:syncCurrent") headers["x-id-token"] = idToken;

      const resp = await fetch(`${apiUrl}/api/v1/${kind}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path, args: args ?? {}, format: "json" }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        status?: string;
        value?: Result;
        errorMessage?: string;
        code?: string;
      };
      if (resp.ok && body.status === "success") {
        return body.value as Result;
      }
      throw new ApiError(body.errorMessage ?? `HTTP ${resp.status}`, resp.status, body.code);
    },
    [apiUrl, accessToken, idToken],
  );

  const isOperator = userGroups.includes("operators");

  useEffect(() => {
    const onStatus = (connected: boolean) => {
      setRealtimeConnected(connected);
      if (connected) invalidate(PUSHED_TOPICS);
    };
    const onKinds = (kinds: string[]) => invalidate(PUSHED_TOPICS.filter((topic) => kinds.includes(topic)));

    if (appsyncEventsUrl && appsyncHttpDomain && accessToken && userId) {
      const disconnect = connectAppSyncEvents({
        realtimeUrl: appsyncEventsUrl,
        httpDomain: appsyncHttpDomain,
        accessToken,
        channels: [
          `/default/owner/${userId}/sessions`,
          `/default/owner/${userId}/steps`,
          "/default/public/runners",
          "/default/public/catalog",
          ...(isOperator ? ["/default/operators/sessions"] : []),
        ],
        onKinds,
        onStatus,
      });
      return () => {
        disconnect();
        setRealtimeConnected(false);
      };
    }

    if (!appsyncEventsUrl && typeof EventSource !== "undefined") {
      const source = new EventSource(`${apiUrl}/api/v1/events`);
      source.onopen = () => onStatus(true);
      source.onmessage = (event) => onKinds(eventKinds(event.data));
      source.onerror = () => onStatus(false);
      return () => source.close();
    }

    return undefined;
  }, [apiUrl, appsyncEventsUrl, appsyncHttpDomain, accessToken, userId, isOperator, invalidate]);

  const value = useMemo<ControlPlaneContextValue>(
    () => ({ call, subscribe, invalidate, realtimeConnected, authKey }),
    [call, subscribe, invalidate, realtimeConnected, authKey],
  );

  return <ControlPlaneContext.Provider value={value}>{children}</ControlPlaneContext.Provider>;
}
