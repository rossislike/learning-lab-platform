import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type {
  AreaRecord,
  LabRecord,
  PublicSession,
  RunnerHeartbeatRecord,
  UserRecord,
} from "../../control-plane/domain/types";
import type { ExerciseTimes } from "../../control-plane/domain/exerciseTimes";
import type { EndpointScope } from "../../control-plane/domain/accessPolicy";
import { backoffMs, isTransientError } from "./apiError";

export type StepListResult = {
  currentStep: number;
  totalSteps: number;
  results: Array<{
    stepIndex: number;
    status: "pending" | "passed" | "failed";
    output?: string;
    attempts: number;
    verifiedAt?: number;
  }>;
};

export type BootstrapBundle = {
  routeId: string;
  scopes: EndpointScope[];
  codes: Partial<Record<EndpointScope, string>>;
  expiresAt: number;
};

export type QueryTopic = "catalog" | "sessions" | "steps" | "runners" | "users";

export type QueryDef<Args, Result> = {
  readonly kind: "query";
  readonly path: string;
  readonly topic: QueryTopic;
  readonly live?: boolean;
  readonly _args?: Args;
  readonly _result?: Result;
};

export type MutationDef<Args, Result> = {
  readonly kind: "mutation";
  readonly path: string;
  readonly invalidates: readonly QueryTopic[];
  readonly _args?: Args;
  readonly _result?: Result;
};

function q<Args, Result>(path: string, topic: QueryTopic, live = false): QueryDef<Args, Result> {
  return { kind: "query", path, topic, live };
}

function m<Args, Result>(path: string, invalidates: readonly QueryTopic[]): MutationDef<Args, Result> {
  return { kind: "mutation", path, invalidates };
}

export const api = {
  areas: {
    list: q<Record<string, never>, AreaRecord[]>("areas:list", "catalog"),
    getBySlug: q<{ slug: string }, AreaRecord | null>("areas:getBySlug", "catalog"),
  },
  labs: {
    list: q<Record<string, never>, LabRecord[]>("labs:list", "catalog"),
    listByArea: q<{ area: string }, LabRecord[]>("labs:listByArea", "catalog"),
    getBySlug: q<{ slug: string }, LabRecord | null>("labs:getBySlug", "catalog"),
    get: q<{ labId: string }, LabRecord | null>("labs:get", "catalog"),
    seedScenarios: m<Record<string, never>, string[]>("labs:seedScenarios", ["catalog"]),
  },
  users: {
    viewer: q<Record<string, never>, { user: UserRecord | null; operator: boolean }>("users:viewer", "users"),
    syncCurrent: m<Record<string, never>, UserRecord>("users:syncCurrent", ["users"]),
  },
  progress: {
    completedLabs: q<Record<string, never>, string[]>("progress:completedLabs", "steps", true),
    // Not live: it only changes with a completion, which also changes the session.
    exerciseTimes: q<Record<string, never>, ExerciseTimes[]>("progress:exerciseTimes", "sessions"),
  },
  runners: {
    latest: q<{ runner: "kubernetes" }, RunnerHeartbeatRecord | null>("runners:latest", "runners", true),
  },
  sessions: {
    list: q<Record<string, never>, PublicSession[]>("sessions:list", "sessions", true),
    listAll: q<Record<string, never>, PublicSession[]>("sessions:listAll", "sessions", true),
    request: m<{ labId: string; learnerLabel: string; ttlSeconds?: number }, string>("sessions:request", ["sessions"]),
    stop: m<{ sessionId: string; reason?: string }, null>("sessions:stop", ["sessions"]),
  },
  steps: {
    listForSession: q<{ sessionId: string }, StepListResult>("steps:listForSession", "steps", true),
    setCurrentStep: m<{ sessionId: string; step: number }, number>("steps:setCurrentStep", ["steps", "sessions"]),
  },
  workspaceAccess: {
    issueBootstrap: m<{ sessionId: string }, BootstrapBundle>("workspaceAccess:issueBootstrap", []),
  },
} as const;

export type Listener = () => void;

export type ControlPlaneContextValue = {
  call: <Result>(kind: "query" | "mutation", path: string, args: unknown) => Promise<Result>;
  subscribe: (topic: QueryTopic, listener: Listener) => () => void;
  invalidate: (topics: readonly QueryTopic[]) => void;
  realtimeConnected: boolean;
  authKey: string;
};

export const ControlPlaneContext = createContext<ControlPlaneContextValue | null>(null);

/** Consecutive transient failures before a query that never loaded reports them. */
const MAX_SILENT_FAILURES = 5;
/** How often live queries poll: without realtime updates, and as a safety net with them. */
const POLL_MS = 2_000;
const POLL_REALTIME_MS = 15_000;

export type QueryState<Result> = { value: Result | undefined; error: unknown };

/**
 * Loads a query and keeps it current. A transient failure is retried and keeps
 * the last value; `error` is set when the API refused the query, or when it
 * keeps failing before anything was loaded.
 */
export function useControlPlaneQueryState<Args, Result>(
  def: QueryDef<Args, Result>,
  args?: Args | "skip",
): QueryState<Result> {
  const ctx = useContext(ControlPlaneContext);
  if (!ctx) throw new Error("useControlPlaneQueryState must be used inside ControlPlaneProvider");

  const skipped = args === "skip";
  const serializedArgs = skipped ? "skip" : JSON.stringify(args ?? {});
  const [state, setState] = useState<QueryState<Result> & { key: string }>({
    key: "",
    value: undefined,
    error: undefined,
  });

  const requestKey = `${ctx.authKey}:${def.path}:${serializedArgs}`;

  useEffect(() => {
    if (skipped) return;
    const parsedArgs = JSON.parse(serializedArgs);
    let active = true;
    let started = 0;
    let settled = 0;
    let failures = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const fail = (error: unknown) => {
      if (!isTransientError(error)) {
        setState({ key: requestKey, value: undefined, error });
        return;
      }
      failures += 1;
      if (failures >= MAX_SILENT_FAILURES) {
        setState((previous) =>
          previous.key === requestKey && previous.value !== undefined
            ? previous
            : { key: requestKey, value: undefined, error },
        );
      }
      clearTimeout(retry);
      retry = setTimeout(load, backoffMs(failures - 1));
    };

    const load = () => {
      started += 1;
      const request = started;
      // Requests overlap; an answer older than the one shown is dropped.
      const isStale = () => !active || request < settled;
      ctx.call<Result>("query", def.path, parsedArgs).then(
        (value) => {
          if (isStale()) return;
          settled = request;
          failures = 0;
          clearTimeout(retry);
          setState({ key: requestKey, value, error: undefined });
        },
        (error: unknown) => {
          if (isStale()) return;
          settled = request;
          fail(error);
        },
      );
    };

    load();
    const unsubscribe = ctx.subscribe(def.topic, load);
    const poll = def.live ? setInterval(load, ctx.realtimeConnected ? POLL_REALTIME_MS : POLL_MS) : undefined;

    return () => {
      active = false;
      unsubscribe();
      clearInterval(poll);
      clearTimeout(retry);
    };
  }, [ctx, def.path, def.topic, def.live, skipped, serializedArgs, requestKey]);

  if (skipped || state.key !== requestKey) return { value: undefined, error: undefined };
  return { value: state.value, error: state.error };
}

/** The query's value, or undefined while it loads. Throws its error for the ErrorBoundary to show. */
export function useControlPlaneQuery<Args, Result>(
  def: QueryDef<Args, Result>,
  args?: Args | "skip",
): Result | undefined {
  const { value, error } = useControlPlaneQueryState(def, args);
  if (error !== undefined) throw error;
  return value;
}

export function useControlPlaneMutation<Args, Result>(
  def: MutationDef<Args, Result>,
): (args: Args) => Promise<Result> {
  const ctx = useContext(ControlPlaneContext);
  if (!ctx) throw new Error("useControlPlaneMutation must be used inside ControlPlaneProvider");

  return useCallback(
    async (args: Args): Promise<Result> => {
      const result = await ctx.call<Result>("mutation", def.path, args);
      if (def.invalidates.length > 0) ctx.invalidate(def.invalidates);
      return result;
    },
    [ctx, def.path, def.invalidates],
  );
}
