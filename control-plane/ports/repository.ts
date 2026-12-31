import type {
  AccessGrantRecord,
  AreaRecord,
  BootstrapCodeRecord,
  DomainChangeEvent,
  ExerciseTimeRecord,
  LabRecord,
  LeaseRecord,
  ProgressRecord,
  RouteRecord,
  RunnerHeartbeatRecord,
  ScenarioArtifactApprovalRecord,
  SessionEventRecord,
  SessionRecord,
  SessionStepRecord,
  UserRecord,
} from "../domain/types.ts";
import type { SessionLifecycleStatus } from "../domain/sessionLifecycle.ts";

export type SessionAdmissionResult =
  | { ok: true; sessionId: string }
  | { ok: false; reason: "owner-active" | "quota-reached" };

export type ConsumeBootstrapResult =
  | { ok: true }
  | { ok: false; reason: "already-consumed" };

/**
 * Hexagonal output port (one method per access pattern from
 * docs/dynamodb-data-model.md). Implementations:
 *   - DynamoDbControlPlaneRepository (production / DynamoDB Local)
 *   - InMemoryControlPlaneRepository (offline unit tests & local dev)
 */
export interface ControlPlaneRepository {
  // --- Users ----------------------------------------------------------------
  upsertUser(input: {
    tokenIdentifier: string;
    subject: string;
    displayName: string;
    email?: string;
    imageUrl?: string;
    timestamp: number;
    newUserId: string;
  }): Promise<UserRecord>;
  getUserByTokenIdentifier(tokenIdentifier: string): Promise<UserRecord | null>;
  listUsersBySubject(subject: string): Promise<UserRecord[]>;
  listUsersByEmail(email: string): Promise<UserRecord[]>;
  setUserRole(tokenIdentifier: string, role: "operator" | undefined, timestamp: number): Promise<UserRecord | null>;

  // --- Catalog (Areas & Labs) -----------------------------------------------
  listAreas(): Promise<AreaRecord[]>;
  getAreaBySlug(slug: string): Promise<AreaRecord | null>;
  upsertArea(area: Omit<AreaRecord, "_id" | "createdAt"> & { _id?: string; createdAt?: number }): Promise<AreaRecord>;

  listActiveLabs(): Promise<LabRecord[]>;
  listAllLabs(): Promise<LabRecord[]>;
  listActiveLabsByArea(area: string): Promise<LabRecord[]>;
  getLabById(labId: string): Promise<LabRecord | null>;
  getLabBySlug(slug: string): Promise<LabRecord | null>;
  upsertLabBySlug(input: Omit<LabRecord, "_id" | "createdAt"> & { newLabId: string; timestamp: number }): Promise<LabRecord>;
  archiveLab(labId: string, timestamp: number): Promise<void>;

  // --- Scenario Artifact Approvals ------------------------------------------
  listActiveApprovals(labId: string, environment: "dev"): Promise<ScenarioArtifactApprovalRecord[]>;
  /**
   * Atomically supersedes `supersedeIds` and activates `newApproval`. False
   * when another approval was activated or superseded since they were listed.
   */
  replaceActiveApprovals(input: {
    supersedeIds: string[];
    labId: string;
    environment: "dev";
    newApproval: ScenarioArtifactApprovalRecord;
    timestamp: number;
  }): Promise<boolean>;

  // --- Sessions & Atomic Admission / Lifecycle ------------------------------
  getSession(sessionId: string): Promise<SessionRecord | null>;
  listSessionsByOwner(ownerKey: string, limit: number): Promise<SessionRecord[]>;
  listAllSessions(limit: number): Promise<SessionRecord[]>;
  listActiveSessions(): Promise<SessionRecord[]>;
  listUncleanedTerminalSessions(limit: number): Promise<SessionRecord[]>;
  getSessionWithEvents(
    sessionId: string,
    eventLimit: number,
  ): Promise<{ session: SessionRecord | null; events: SessionEventRecord[] }>;

  requestSessionAtomic(input: {
    session: SessionRecord;
    progress: ProgressRecord;
    event: SessionEventRecord;
    maxActiveSessions: number;
  }): Promise<SessionAdmissionResult>;

  /** False when the session is not in `expectedStatus` or `requiredLease` is held by someone else. */
  transitionSession(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    patch: Partial<SessionRecord>;
    clearFields?: Array<"agentTokenHash" | "agentTokenExpiresAt">;
    releaseActiveSlot?: { ownerKey: string };
    requiredLease?: { name: string; holder: string };
    removeFromWorkQueue?: boolean;
    routeUpdate?: RouteRecord;
    progressPatch?: Partial<ProgressRecord>;
    event?: SessionEventRecord;
  }): Promise<boolean>;

  updateSessionMetadata(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    patch: Partial<SessionRecord>;
    routeUpdate?: RouteRecord;
  }): Promise<boolean>;

  appendSessionEvent(event: SessionEventRecord): Promise<void>;

  // --- Steps & Progress -----------------------------------------------------
  getSessionAndSteps(
    sessionId: string,
  ): Promise<{ session: SessionRecord | null; steps: SessionStepRecord[] }>;
  /** False when the session changed status or step since they were read. */
  saveStepNavigation(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    /** The step this move was planned from; undefined when the session had none. */
    expectedStep: number | undefined;
    currentStep: number;
    timestamp: number;
    /** Start the exercise timer at `timestamp`, unless it already started. */
    startsExercise: boolean;
    progressPatch: {
      completedSteps: number;
      totalSteps: number;
      complete: boolean;
      updatedAt: number;
    };
    completion?: { ownerKey: string; labId: string; completedAt: number };
    /** Only on the first completion of an attempt whose timer was started. */
    exerciseTime?: ExerciseTimeRecord;
  }): Promise<boolean>;
  /**
   * False when the step was written concurrently (`expectedAttempts` moved) or
   * the session changed status or agent token since they were read.
   */
  saveStepResult(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    expectedTokenHash: string;
    /** Attempts of the step row this result was computed from; undefined when there was none. */
    expectedAttempts: number | undefined;
    step: SessionStepRecord;
    event: SessionEventRecord;
    progressPatch: {
      completedSteps: number;
      totalSteps: number;
      complete: boolean;
      updatedAt: number;
    };
    completion?: { ownerKey: string; labId: string; completedAt: number };
  }): Promise<boolean>;
  listCompletedLabIds(ownerKey: string | null): Promise<string[]>;
  /** Every timed completion of one learner, or of everyone for null (local mode). */
  listExerciseTimes(ownerKey: string | null): Promise<ExerciseTimeRecord[]>;
  getProgressBySession(sessionId: string): Promise<ProgressRecord | null>;

  // --- Workspace Access (Bootstrap, Grants, Routes) -------------------------
  createBootstrapCodes(input: {
    codes: BootstrapCodeRecord[];
    event: SessionEventRecord;
  }): Promise<void>;
  getBootstrapCodeByHash(codeHash: string): Promise<BootstrapCodeRecord | null>;
  consumeBootstrapAtomic(input: {
    codeHash: string;
    consumedAt: number;
    grant: AccessGrantRecord;
    event: SessionEventRecord;
  }): Promise<ConsumeBootstrapResult>;
  getAccessGrant(grantId: string): Promise<AccessGrantRecord | null>;
  revokeAccessGrant(grantId: string, reason: string, timestamp: number): Promise<boolean>;
  revokeAllActiveGrantsForSession(sessionId: string, reason: string, timestamp: number): Promise<number>;
  getRoute(routeId: string): Promise<RouteRecord | null>;

  // --- Runners & Leases -----------------------------------------------------
  upsertRunnerHeartbeat(heartbeat: RunnerHeartbeatRecord): Promise<RunnerHeartbeatRecord>;
  listRunnerHeartbeats(runner: "kubernetes"): Promise<RunnerHeartbeatRecord[]>;
  getLease(name: string): Promise<LeaseRecord | null>;
  acquireLease(input: {
    name: string;
    holder: string;
    now: number;
    expiresAt: number;
  }): Promise<boolean>;
}

export interface EventPublisher {
  publish(events: DomainChangeEvent[]): Promise<void>;
}

export interface Clock {
  now(): number;
}
