import type { EndpointScope } from "./accessPolicy.ts";
import type { ScenarioRuntimeContract } from "./scenarioArtifactPolicy.ts";
import type { SessionLifecycleStatus } from "./sessionLifecycle.ts";

export type ScenarioKind = "terminal" | "react";
export type WorkspaceTab = "terminal" | "editor" | "preview";

export type ScenarioWorkspace = {
  cwd: string;
  user: "learner" | "root";
};

export type ScenarioReact = {
  previewPort: number;
  installCommand: string;
  devCommand: string;
  testCommand: string;
};

export type ScenarioStep = {
  title: string;
  content: string;
  setup?: string;
  verify?: string;
};

export type AuthIdentity = {
  subject: string;
  issuer: string;
  tokenIdentifier: string;
  name?: string;
  email?: string;
  pictureUrl?: string;
};

export type UserRecord = {
  _id: string;
  subject: string;
  tokenIdentifier: string;
  displayName: string;
  email?: string;
  imageUrl?: string;
  role?: "operator";
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
};

export type AreaRecord = {
  _id: string;
  slug: string;
  title: string;
  summary: string;
  displayOrder: number;
  createdAt: number;
  updatedAt: number;
};

export type LabRecord = {
  _id: string;
  slug: string;
  title: string;
  summary: string;
  status: "draft" | "active" | "archived";
  difficulty: number;
  tags: string[];
  displayOrder?: number;
  manifestVersion?: number;
  area?: string;
  kind?: ScenarioKind;
  difficultyLabel?: string;
  ttlSeconds?: number;
  tabs?: WorkspaceTab[];
  workspace?: ScenarioWorkspace;
  setup?: string;
  intro?: string;
  finish?: string;
  steps?: ScenarioStep[];
  react?: ScenarioReact;
  domainTitle?: string;
  domainSummary?: string;
  scenarioLabel?: string;
  sourceDir?: string;
  templatePath?: string;
  validationCommand?: string;
  previewCommand?: string;
  remediationFile?: string;
  expectedBehavior?: string;
  createdAt: number;
  updatedAt: number;
};

export type ScenarioArtifactApprovalRecord = {
  _id: string;
  labId: string;
  slug: string;
  environment: "dev";
  artifactSha256: string;
  artifactKey: string;
  artifactSizeBytes: number;
  manifestSha256: string;
  manifestKey: string;
  sourceManifestSha256: string;
  runtime: ScenarioRuntimeContract;
  schemaVersion: number;
  status: "active" | "superseded";
  approvedAt: number;
  supersededAt?: number;
};

export type HostedScenarioSnapshot = {
  approvalId: string;
  environment: "dev";
  slug: string;
  artifactSha256: string;
  artifactKey: string;
  artifactSizeBytes: number;
  manifestSha256: string;
  manifestKey: string;
  sourceManifestSha256: string;
  runtime: ScenarioRuntimeContract;
  schemaVersion: number;
};

export type SessionRecord = {
  _id: string;
  labId: string;
  learnerLabel: string;
  ownerSubject?: string;
  sessionOwnerKey?: string;
  status: SessionLifecycleStatus;
  runner: "kubernetes";
  routeId?: string;
  podName?: string;
  podIp?: string;
  agentPort?: number;
  workspaceUrl?: string;
  previewUrl?: string;
  terminalUrl?: string;
  editorProvider?: string;
  editorContainerName?: string;
  editorPort?: number;
  previewPort?: number;
  toolsPort?: number;
  workspacePath?: string;
  runnerResourceId?: string;
  hostedScenario?: HostedScenarioSnapshot;
  lastCheckSummary?: string;
  lastCheckScore?: number;
  currentStep?: number;
  agentTokenHash?: string;
  agentTokenExpiresAt?: number;
  ttlSeconds: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  startingAt?: number;
  startedAt?: number;
  startupDurationMs?: number;
  lastCheckStartedAt?: number;
  lastCheckCompletedAt?: number;
  lastValidationDurationMs?: number;
  /** The learner first pressed START; unset for playgrounds. Starts the exercise timer. */
  exerciseStartedAt?: number;
  /** The learner first reached the finish page with every step completed. Stops the exercise timer. */
  completedAt?: number;
  /** The session became stopped, expired or errored. */
  stoppedAt?: number;
  stopReason?: string;
  cleanupRequestedAt?: number;
  cleanedAt?: number;
  cleanupDurationMs?: number;
  cleanupSummary?: string;
  removedFromListAt?: number;
};

/**
 * Browser-safe projection of a SessionRecord (ADR 0003:96): never exposes
 * internal pod IP addresses or session-agent token credentials.
 */
export type PublicSession = Omit<
  SessionRecord,
  "podIp" | "agentTokenHash" | "agentTokenExpiresAt"
>;

export function toPublicSession(session: SessionRecord): PublicSession {
  const {
    podIp: _podIp,
    agentTokenHash: _agentTokenHash,
    agentTokenExpiresAt: _agentTokenExpiresAt,
    ...publicFields
  } = session;
  void _podIp;
  void _agentTokenHash;
  void _agentTokenExpiresAt;
  return publicFields;
}

export type BootstrapCodeRecord = {
  _id: string;
  sessionId: string;
  routeId: string;
  scope: EndpointScope;
  ownerKey: string;
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
};

export type AccessGrantRecord = {
  _id: string;
  sessionId: string;
  routeId: string;
  scope: EndpointScope;
  role: "owner";
  ownerKey: string;
  verifierHash: string;
  status: "active" | "revoked" | "expired";
  issuedAt: number;
  lastUsedAt?: number;
  expiresAt: number;
  revokedAt?: number;
  revokedReason?: string;
};

export type RouteRecord = {
  routeId: string;
  sessionId: string;
  status: SessionLifecycleStatus;
  podIp?: string;
  agentPort?: number;
  previewPort?: number;
  expiresAt: number;
  updatedAt: number;
};

export type LeaseRecord = {
  name: string;
  holder: string;
  generation: number;
  expiresAt: number;
  updatedAt: number;
};

export type SessionStepRecord = {
  sessionId: string;
  /** Cognito `sub` of the session owner: scopes the real-time channel of step changes. */
  ownerSubject?: string;
  stepIndex: number;
  status: "pending" | "passed" | "failed";
  output?: string;
  attempts: number;
  verifiedAt?: number;
  lastIdempotencyKey?: string;
  createdAt: number;
  updatedAt: number;
};

export type SessionEventRecord = {
  _id: string;
  sessionId: string;
  level: "info" | "warn" | "error";
  message: string;
  metadata?: unknown;
  createdAt: number;
};

/** Browser-safe event: runner payloads in `metadata` stay in the audit log. */
export type PublicSessionEvent = Omit<SessionEventRecord, "metadata">;

export function toPublicSessionEvent(event: SessionEventRecord): PublicSessionEvent {
  return {
    _id: event._id,
    sessionId: event.sessionId,
    level: event.level,
    message: event.message,
    createdAt: event.createdAt,
  };
}

export type ProgressRecord = {
  sessionId: string;
  labId: string;
  learnerLabel: string;
  ownerSubject?: string;
  sessionOwnerKey?: string;
  status: SessionLifecycleStatus;
  score?: number;
  summary?: string;
  completedSteps?: number;
  totalSteps?: number;
  /** When the session was requested; the time spent counts from `exerciseStartedAt`. */
  startedAt: number;
  exerciseStartedAt?: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
};

/** How long one attempt (session) took, from its first START to its first completion. */
export type ExerciseTimeRecord = {
  ownerKey: string;
  labId: string;
  sessionId: string;
  durationMs: number;
  completedAt: number;
};

export type RunnerHeartbeatRecord = {
  runner: "kubernetes";
  runnerId: string;
  pollMs: number;
  pid?: number;
  hostname?: string;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
};

export type DomainChangeEvent = {
  channel: string;
  kind: "sessions" | "steps" | "runners" | "catalog";
  sessionId?: string;
  ownerKey?: string;
  timestamp: number;
};
