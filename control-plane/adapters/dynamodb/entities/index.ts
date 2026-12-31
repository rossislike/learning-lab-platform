// Single-table entity definitions (docs/dynamodb-data-model.md).
// Key templates and DynamoDB AttributeValue marshalling live exclusively here:
// nothing outside this module constructs PK/SK/GSI keys or reads raw AttributeValues.

import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import type { EndpointScope } from "../../../domain/accessPolicy.ts";
import { zeroPad } from "../../../domain/ids.ts";
import type { ScenarioRuntimeContract } from "../../../domain/scenarioArtifactPolicy.ts";
import { isActiveSessionStatus, type SessionLifecycleStatus } from "../../../domain/sessionLifecycle.ts";
import type {
  AccessGrantRecord,
  AreaRecord,
  BootstrapCodeRecord,
  ExerciseTimeRecord,
  HostedScenarioSnapshot,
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
} from "../../../domain/types.ts";

export type DynamoItem = Record<string, AttributeValue>;

const TTL_CLEANUP_BUFFER_SECONDS = 3600;

export function toAttr(value: unknown): AttributeValue {
  if (value === null || value === undefined) return { NULL: true };
  if (typeof value === "string") return { S: value };
  if (typeof value === "number") return { N: String(value) };
  if (typeof value === "boolean") return { BOOL: value };
  if (Array.isArray(value)) return { L: value.map((entry) => toAttr(entry)) };
  if (typeof value === "object") {
    const map: Record<string, AttributeValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) map[k] = toAttr(v);
    }
    return { M: map };
  }
  return { S: String(value) };
}

export function fromAttr(attr: AttributeValue | undefined): unknown {
  if (!attr || attr.NULL) return undefined;
  if (attr.S !== undefined) return attr.S;
  if (attr.N !== undefined) return Number(attr.N);
  if (attr.BOOL !== undefined) return attr.BOOL;
  if (attr.L !== undefined) return attr.L.map((entry) => fromAttr(entry));
  if (attr.M !== undefined) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(attr.M)) {
      const parsed = fromAttr(v);
      if (parsed !== undefined) out[k] = parsed;
    }
    return out;
  }
  return undefined;
}

function str(item: DynamoItem, key: string): string {
  const val = item[key]?.S;
  if (val === undefined) throw new Error(`Missing string attribute ${key}`);
  return val;
}

function optStr(item: DynamoItem, key: string): string | undefined {
  return item[key]?.S;
}

function num(item: DynamoItem, key: string): number {
  const val = item[key]?.N;
  if (val === undefined) throw new Error(`Missing number attribute ${key}`);
  return Number(val);
}

function optNum(item: DynamoItem, key: string): number | undefined {
  const val = item[key]?.N;
  return val !== undefined ? Number(val) : undefined;
}

function putOptional(item: DynamoItem, key: string, value: unknown) {
  if (value !== undefined) item[key] = toAttr(value);
}

// --- Entity key builders & serializers --------------------------------------

export const UserEntity = {
  type: "User" as const,
  key(tokenIdentifier: string): DynamoItem {
    return { PK: { S: `USER#${tokenIdentifier}` }, SK: { S: "USER" } };
  },
  gsi1pk(subject: string): AttributeValue {
    return { S: `USER_SUB#${subject}` };
  },
  gsi2pk(email: string): AttributeValue {
    return { S: `USER_EMAIL#${email.toLowerCase()}` };
  },
  gsi1(subject: string, tokenIdentifier: string): DynamoItem {
    return { GSI1PK: { S: `USER_SUB#${subject}` }, GSI1SK: { S: `USER#${tokenIdentifier}` } };
  },
  gsi2(email: string | undefined, tokenIdentifier: string): DynamoItem {
    if (!email) return {};
    return { GSI2PK: { S: `USER_EMAIL#${email.toLowerCase()}` }, GSI2SK: { S: `USER#${tokenIdentifier}` } };
  },
  toItem(user: UserRecord): DynamoItem {
    const item: DynamoItem = {
      ...UserEntity.key(user.tokenIdentifier),
      ...UserEntity.gsi1(user.subject, user.tokenIdentifier),
      ...UserEntity.gsi2(user.email, user.tokenIdentifier),
      Type: { S: UserEntity.type },
      userId: { S: user._id },
      subject: { S: user.subject },
      tokenIdentifier: { S: user.tokenIdentifier },
      displayName: { S: user.displayName },
      createdAt: { N: String(user.createdAt) },
      updatedAt: { N: String(user.updatedAt) },
      lastSeenAt: { N: String(user.lastSeenAt) },
    };
    putOptional(item, "email", user.email);
    putOptional(item, "imageUrl", user.imageUrl);
    putOptional(item, "role", user.role);
    return item;
  },
  fromItem(item: DynamoItem): UserRecord {
    const role = optStr(item, "role");
    return {
      _id: str(item, "userId"),
      subject: str(item, "subject"),
      tokenIdentifier: str(item, "tokenIdentifier"),
      displayName: str(item, "displayName"),
      ...(optStr(item, "email") !== undefined ? { email: optStr(item, "email") } : {}),
      ...(optStr(item, "imageUrl") !== undefined ? { imageUrl: optStr(item, "imageUrl") } : {}),
      ...(role === "operator" ? { role } : {}),
      createdAt: num(item, "createdAt"),
      updatedAt: num(item, "updatedAt"),
      lastSeenAt: num(item, "lastSeenAt"),
    };
  },
};

export const AreaEntity = {
  type: "Area" as const,
  CATALOG_PK: "CATALOG#AREAS",
  key(slug: string): DynamoItem {
    return { PK: { S: `AREA#${slug}` }, SK: { S: "AREA" } };
  },
  gsi1(displayOrder: number, slug: string): DynamoItem {
    return {
      GSI1PK: { S: AreaEntity.CATALOG_PK },
      GSI1SK: { S: `AREA#${zeroPad(displayOrder, 5)}#${slug}` },
    };
  },
  toItem(area: AreaRecord): DynamoItem {
    return {
      ...AreaEntity.key(area.slug),
      ...AreaEntity.gsi1(area.displayOrder, area.slug),
      Type: { S: AreaEntity.type },
      areaId: { S: area._id },
      slug: { S: area.slug },
      title: { S: area.title },
      summary: { S: area.summary },
      displayOrder: { N: String(area.displayOrder) },
      createdAt: { N: String(area.createdAt) },
      updatedAt: { N: String(area.updatedAt) },
    };
  },
  fromItem(item: DynamoItem): AreaRecord {
    return {
      _id: str(item, "areaId"),
      slug: str(item, "slug"),
      title: str(item, "title"),
      summary: str(item, "summary"),
      displayOrder: num(item, "displayOrder"),
      createdAt: num(item, "createdAt"),
      updatedAt: num(item, "updatedAt"),
    };
  },
};

export const LabSlugEntity = {
  type: "LabSlug" as const,
  key(slug: string): DynamoItem {
    return { PK: { S: `LAB_SLUG#${slug}` }, SK: { S: "LAB_SLUG" } };
  },
  toItem(slug: string, labId: string): DynamoItem {
    return {
      ...LabSlugEntity.key(slug),
      Type: { S: LabSlugEntity.type },
      slug: { S: slug },
      labId: { S: labId },
    };
  },
  fromItem(item: DynamoItem): { slug: string; labId: string } {
    return { slug: str(item, "slug"), labId: str(item, "labId") };
  },
};

export const LabEntity = {
  type: "Lab" as const,
  CATALOG_PK: "CATALOG#LABS",
  key(labId: string): DynamoItem {
    return { PK: { S: `LAB#${labId}` }, SK: { S: "LAB" } };
  },
  gsi1(status: LabRecord["status"], labId: string): DynamoItem {
    return {
      GSI1PK: { S: LabEntity.CATALOG_PK },
      GSI1SK: { S: `${status.toUpperCase()}#${labId}` },
    };
  },
  gsi2pk(area: string): AttributeValue {
    return { S: `LAB_AREA#${area}` };
  },
  gsi2(lab: Pick<LabRecord, "_id" | "status" | "area" | "displayOrder" | "title">): DynamoItem {
    if (lab.status !== "active" || !lab.area) return {};
    return {
      GSI2PK: { S: `LAB_AREA#${lab.area}` },
      GSI2SK: { S: `ORDER#${zeroPad(lab.displayOrder ?? 999, 5)}#${lab.title.toLowerCase()}#${lab._id}` },
    };
  },
  toItem(lab: LabRecord): DynamoItem {
    const item: DynamoItem = {
      ...LabEntity.key(lab._id),
      ...LabEntity.gsi1(lab.status, lab._id),
      ...LabEntity.gsi2(lab),
      Type: { S: LabEntity.type },
      labId: { S: lab._id },
      slug: { S: lab.slug },
      title: { S: lab.title },
      summary: { S: lab.summary },
      status: { S: lab.status },
      difficulty: { N: String(lab.difficulty) },
      tags: toAttr(lab.tags),
      createdAt: { N: String(lab.createdAt) },
      updatedAt: { N: String(lab.updatedAt) },
    };
    const optionalKeys: Array<keyof LabRecord> = [
      "displayOrder",
      "manifestVersion",
      "area",
      "kind",
      "difficultyLabel",
      "ttlSeconds",
      "tabs",
      "workspace",
      "setup",
      "intro",
      "finish",
      "steps",
      "react",
      "domainTitle",
      "domainSummary",
      "scenarioLabel",
      "sourceDir",
      "templatePath",
      "validationCommand",
      "previewCommand",
      "remediationFile",
      "expectedBehavior",
    ];
    for (const k of optionalKeys) putOptional(item, k, lab[k]);
    return item;
  },
  fromItem(item: DynamoItem): LabRecord {
    const raw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(item)) {
      if (["PK", "SK", "GSI1PK", "GSI1SK", "GSI2PK", "GSI2SK", "Type"].includes(k)) continue;
      raw[k] = fromAttr(v);
    }
    const { labId, ...rest } = raw;
    return { _id: String(labId), ...(rest as Omit<LabRecord, "_id">) };
  },
};

export const ApprovalEntity = {
  type: "ScenarioArtifactApproval" as const,
  key(labId: string, environment: "dev", approvalId: string): DynamoItem {
    return { PK: { S: `LAB#${labId}` }, SK: { S: `APPROVAL#${environment}#${approvalId}` } };
  },
  pk(labId: string): AttributeValue {
    return { S: `LAB#${labId}` };
  },
  skPrefix(environment: "dev"): AttributeValue {
    return { S: `APPROVAL#${environment}#` };
  },
  gsi1pk(labId: string, environment: "dev"): AttributeValue {
    return { S: `APPROVAL_ACTIVE#${labId}#${environment}` };
  },
  gsi1(approval: Pick<ScenarioArtifactApprovalRecord, "_id" | "labId" | "environment" | "status">): DynamoItem {
    if (approval.status !== "active") return {};
    return {
      GSI1PK: ApprovalEntity.gsi1pk(approval.labId, approval.environment),
      GSI1SK: { S: `APPROVAL#${approval._id}` },
    };
  },
  toItem(approval: ScenarioArtifactApprovalRecord): DynamoItem {
    const item: DynamoItem = {
      ...ApprovalEntity.key(approval.labId, approval.environment, approval._id),
      ...ApprovalEntity.gsi1(approval),
      Type: { S: ApprovalEntity.type },
      approvalId: { S: approval._id },
      labId: { S: approval.labId },
      slug: { S: approval.slug },
      environment: { S: approval.environment },
      artifactSha256: { S: approval.artifactSha256 },
      artifactKey: { S: approval.artifactKey },
      artifactSizeBytes: { N: String(approval.artifactSizeBytes) },
      manifestSha256: { S: approval.manifestSha256 },
      manifestKey: { S: approval.manifestKey },
      sourceManifestSha256: { S: approval.sourceManifestSha256 },
      runtime: toAttr(approval.runtime),
      schemaVersion: { N: String(approval.schemaVersion) },
      status: { S: approval.status },
      approvedAt: { N: String(approval.approvedAt) },
    };
    putOptional(item, "supersededAt", approval.supersededAt);
    return item;
  },
  fromItem(item: DynamoItem): ScenarioArtifactApprovalRecord {
    return {
      _id: str(item, "approvalId"),
      labId: str(item, "labId"),
      slug: str(item, "slug"),
      environment: str(item, "environment") as "dev",
      artifactSha256: str(item, "artifactSha256"),
      artifactKey: str(item, "artifactKey"),
      artifactSizeBytes: num(item, "artifactSizeBytes"),
      manifestSha256: str(item, "manifestSha256"),
      manifestKey: str(item, "manifestKey"),
      sourceManifestSha256: str(item, "sourceManifestSha256"),
      runtime: fromAttr(item.runtime) as ScenarioRuntimeContract,
      schemaVersion: num(item, "schemaVersion"),
      status: str(item, "status") as "active" | "superseded",
      approvedAt: num(item, "approvedAt"),
      ...(optNum(item, "supersededAt") !== undefined ? { supersededAt: optNum(item, "supersededAt") } : {}),
    };
  },
};

/**
 * One item per (lab, environment) naming the active approval. Writing it
 * conditionally makes two concurrent approvals conflict even when neither saw
 * an active approval to supersede.
 */
export const ActiveApprovalPointerEntity = {
  type: "ActiveApprovalPointer" as const,
  key(labId: string, environment: "dev"): DynamoItem {
    return { PK: { S: `LAB#${labId}` }, SK: { S: `APPROVAL_ACTIVE#${environment}` } };
  },
  toItem(approval: ScenarioArtifactApprovalRecord): DynamoItem {
    return {
      ...ActiveApprovalPointerEntity.key(approval.labId, approval.environment),
      Type: { S: ActiveApprovalPointerEntity.type },
      labId: { S: approval.labId },
      environment: { S: approval.environment },
      approvalId: { S: approval._id },
      updatedAt: { N: String(approval.approvedAt) },
    };
  },
};

export const SessionEntity = {
  type: "Session" as const,
  WORK_ACTIVE_PK: "SESSION_WORK#ACTIVE",
  WORK_CLEANUP_PK: "SESSION_WORK#CLEANUP",
  ALL_SESSIONS_PK: "SESSIONS#ALL",
  pk(sessionId: string): AttributeValue {
    return { S: `SESSION#${sessionId}` };
  },
  key(sessionId: string): DynamoItem {
    return { PK: { S: `SESSION#${sessionId}` }, SK: { S: "SESSION" } };
  },
  gsi1pk(ownerKey: string): AttributeValue {
    return { S: `OWNER_SESSIONS#${ownerKey}` };
  },
  gsi1(ownerKey: string | undefined, sessionId: string): DynamoItem {
    if (!ownerKey) return {};
    return {
      GSI1PK: { S: `OWNER_SESSIONS#${ownerKey}` },
      GSI1SK: { S: `SESSION#${sessionId}` },
    };
  },
  gsi2(session: Pick<SessionRecord, "_id" | "status" | "updatedAt" | "cleanedAt">): DynamoItem {
    if (isActiveSessionStatus(session.status)) {
      // No status in the sort key: a key change is a delete + insert in the
      // index, and a dispatcher query between the two would miss a live session
      // and delete its pod as an orphan.
      return {
        GSI2PK: { S: SessionEntity.WORK_ACTIVE_PK },
        GSI2SK: { S: `SESSION#${session._id}` },
      };
    }
    if (session.cleanedAt === undefined) {
      return {
        GSI2PK: { S: SessionEntity.WORK_CLEANUP_PK },
        GSI2SK: { S: `${zeroPad(session.updatedAt, 13)}#${session._id}` },
      };
    }
    return {};
  },
  gsi3(sessionId: string): DynamoItem {
    return {
      GSI3PK: { S: SessionEntity.ALL_SESSIONS_PK },
      GSI3SK: { S: `SESSION#${sessionId}` },
    };
  },
  toItem(session: SessionRecord): DynamoItem {
    const item: DynamoItem = {
      ...SessionEntity.key(session._id),
      ...SessionEntity.gsi1(session.sessionOwnerKey, session._id),
      ...SessionEntity.gsi2(session),
      ...SessionEntity.gsi3(session._id),
      Type: { S: SessionEntity.type },
      sessionId: { S: session._id },
      labId: { S: session.labId },
      learnerLabel: { S: session.learnerLabel },
      status: { S: session.status },
      runner: { S: session.runner },
      ttlSeconds: { N: String(session.ttlSeconds) },
      createdAt: { N: String(session.createdAt) },
      updatedAt: { N: String(session.updatedAt) },
      expiresAt: { N: String(session.expiresAt) },
    };
    const optionalKeys: Array<keyof SessionRecord> = [
      "ownerSubject",
      "sessionOwnerKey",
      "routeId",
      "podName",
      "podIp",
      "agentPort",
      "workspaceUrl",
      "previewUrl",
      "terminalUrl",
      "editorProvider",
      "editorContainerName",
      "editorPort",
      "previewPort",
      "toolsPort",
      "workspacePath",
      "runnerResourceId",
      "hostedScenario",
      "lastCheckSummary",
      "lastCheckScore",
      "currentStep",
      "agentTokenHash",
      "agentTokenExpiresAt",
      "startingAt",
      "startedAt",
      "startupDurationMs",
      "lastCheckStartedAt",
      "lastCheckCompletedAt",
      "lastValidationDurationMs",
      "exerciseStartedAt",
      "completedAt",
      "stoppedAt",
      "stopReason",
      "cleanupRequestedAt",
      "cleanedAt",
      "cleanupDurationMs",
      "cleanupSummary",
      "removedFromListAt",
    ];
    for (const k of optionalKeys) putOptional(item, k, session[k]);
    return item;
  },
  fromItem(item: DynamoItem): SessionRecord {
    const raw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(item)) {
      if (["PK", "SK", "GSI1PK", "GSI1SK", "GSI2PK", "GSI2SK", "GSI3PK", "GSI3SK", "Type"].includes(k)) continue;
      raw[k] = fromAttr(v);
    }
    const { sessionId, hostedScenario, ...rest } = raw;
    return {
      _id: String(sessionId),
      ...(rest as Omit<SessionRecord, "_id">),
      ...(hostedScenario !== undefined ? { hostedScenario: hostedScenario as HostedScenarioSnapshot } : {}),
    };
  },
};

export const ActiveOwnerLockEntity = {
  type: "ActiveOwnerLock" as const,
  key(ownerKey: string): DynamoItem {
    return { PK: { S: `ACTIVE_OWNER#${ownerKey}` }, SK: { S: "LOCK" } };
  },
  toItem(ownerKey: string, sessionId: string, createdAt: number): DynamoItem {
    return {
      ...ActiveOwnerLockEntity.key(ownerKey),
      Type: { S: ActiveOwnerLockEntity.type },
      ownerKey: { S: ownerKey },
      sessionId: { S: sessionId },
      createdAt: { N: String(createdAt) },
    };
  },
};

export const ActiveSessionQuotaEntity = {
  type: "ActiveSessionQuota" as const,
  key(): DynamoItem {
    return { PK: { S: "QUOTA#ACTIVE_SESSIONS" }, SK: { S: "COUNTER" } };
  },
};

export const RouteEntity = {
  type: "Route" as const,
  key(routeId: string): DynamoItem {
    return { PK: { S: `ROUTE#${routeId}` }, SK: { S: "ROUTE" } };
  },
  toItem(route: RouteRecord): DynamoItem {
    const item: DynamoItem = {
      ...RouteEntity.key(route.routeId),
      Type: { S: RouteEntity.type },
      routeId: { S: route.routeId },
      sessionId: { S: route.sessionId },
      status: { S: route.status },
      expiresAt: { N: String(route.expiresAt) },
      updatedAt: { N: String(route.updatedAt) },
    };
    putOptional(item, "podIp", route.podIp);
    putOptional(item, "agentPort", route.agentPort);
    putOptional(item, "previewPort", route.previewPort);
    return item;
  },
  fromItem(item: DynamoItem): RouteRecord {
    return {
      routeId: str(item, "routeId"),
      sessionId: str(item, "sessionId"),
      status: str(item, "status") as SessionLifecycleStatus,
      ...(optStr(item, "podIp") !== undefined ? { podIp: optStr(item, "podIp") } : {}),
      ...(optNum(item, "agentPort") !== undefined ? { agentPort: optNum(item, "agentPort") } : {}),
      ...(optNum(item, "previewPort") !== undefined ? { previewPort: optNum(item, "previewPort") } : {}),
      expiresAt: num(item, "expiresAt"),
      updatedAt: num(item, "updatedAt"),
    };
  },
};

export const SessionStepEntity = {
  type: "SessionStep" as const,
  key(sessionId: string, stepIndex: number): DynamoItem {
    return {
      PK: { S: `SESSION#${sessionId}` },
      SK: { S: `STEP#${zeroPad(stepIndex, 4)}` },
    };
  },
  toItem(step: SessionStepRecord): DynamoItem {
    const item: DynamoItem = {
      ...SessionStepEntity.key(step.sessionId, step.stepIndex),
      Type: { S: SessionStepEntity.type },
      sessionId: { S: step.sessionId },
      stepIndex: { N: String(step.stepIndex) },
      status: { S: step.status },
      attempts: { N: String(step.attempts) },
      createdAt: { N: String(step.createdAt) },
      updatedAt: { N: String(step.updatedAt) },
    };
    putOptional(item, "ownerSubject", step.ownerSubject);
    putOptional(item, "output", step.output);
    putOptional(item, "verifiedAt", step.verifiedAt);
    putOptional(item, "lastIdempotencyKey", step.lastIdempotencyKey);
    return item;
  },
  fromItem(item: DynamoItem): SessionStepRecord {
    return {
      sessionId: str(item, "sessionId"),
      stepIndex: num(item, "stepIndex"),
      ...(optStr(item, "ownerSubject") !== undefined ? { ownerSubject: optStr(item, "ownerSubject") } : {}),
      status: str(item, "status") as "pending" | "passed" | "failed",
      ...(optStr(item, "output") !== undefined ? { output: optStr(item, "output") } : {}),
      attempts: num(item, "attempts"),
      ...(optNum(item, "verifiedAt") !== undefined ? { verifiedAt: optNum(item, "verifiedAt") } : {}),
      ...(optStr(item, "lastIdempotencyKey") !== undefined
        ? { lastIdempotencyKey: optStr(item, "lastIdempotencyKey") }
        : {}),
      createdAt: num(item, "createdAt"),
      updatedAt: num(item, "updatedAt"),
    };
  },
};

export const SessionEventEntity = {
  type: "SessionEvent" as const,
  key(sessionId: string, eventId: string): DynamoItem {
    return { PK: { S: `SESSION#${sessionId}` }, SK: { S: `#EVENT#${eventId}` } };
  },
  toItem(event: SessionEventRecord): DynamoItem {
    const item: DynamoItem = {
      ...SessionEventEntity.key(event.sessionId, event._id),
      Type: { S: SessionEventEntity.type },
      eventId: { S: event._id },
      sessionId: { S: event.sessionId },
      level: { S: event.level },
      message: { S: event.message },
      createdAt: { N: String(event.createdAt) },
    };
    putOptional(item, "metadata", event.metadata);
    return item;
  },
  fromItem(item: DynamoItem): SessionEventRecord {
    const metadata = item.metadata !== undefined ? fromAttr(item.metadata) : undefined;
    return {
      _id: str(item, "eventId"),
      sessionId: str(item, "sessionId"),
      level: str(item, "level") as "info" | "warn" | "error",
      message: str(item, "message"),
      ...(metadata !== undefined ? { metadata } : {}),
      createdAt: num(item, "createdAt"),
    };
  },
};

export const ProgressEntity = {
  type: "ProgressRecord" as const,
  key(sessionId: string): DynamoItem {
    return { PK: { S: `SESSION#${sessionId}` }, SK: { S: "PROGRESS" } };
  },
  gsi1(ownerKey: string | undefined, sessionId: string): DynamoItem {
    if (!ownerKey) return {};
    return {
      GSI1PK: { S: `OWNER_PROGRESS#${ownerKey}` },
      GSI1SK: { S: `PROGRESS#${sessionId}` },
    };
  },
  toItem(progress: ProgressRecord): DynamoItem {
    const item: DynamoItem = {
      ...ProgressEntity.key(progress.sessionId),
      ...ProgressEntity.gsi1(progress.sessionOwnerKey, progress.sessionId),
      Type: { S: ProgressEntity.type },
      sessionId: { S: progress.sessionId },
      labId: { S: progress.labId },
      learnerLabel: { S: progress.learnerLabel },
      status: { S: progress.status },
      startedAt: { N: String(progress.startedAt) },
      createdAt: { N: String(progress.createdAt) },
      updatedAt: { N: String(progress.updatedAt) },
    };
    putOptional(item, "ownerSubject", progress.ownerSubject);
    putOptional(item, "sessionOwnerKey", progress.sessionOwnerKey);
    putOptional(item, "score", progress.score);
    putOptional(item, "summary", progress.summary);
    putOptional(item, "completedSteps", progress.completedSteps);
    putOptional(item, "totalSteps", progress.totalSteps);
    putOptional(item, "exerciseStartedAt", progress.exerciseStartedAt);
    putOptional(item, "completedAt", progress.completedAt);
    return item;
  },
  fromItem(item: DynamoItem): ProgressRecord {
    return {
      sessionId: str(item, "sessionId"),
      labId: str(item, "labId"),
      learnerLabel: str(item, "learnerLabel"),
      ...(optStr(item, "ownerSubject") !== undefined ? { ownerSubject: optStr(item, "ownerSubject") } : {}),
      ...(optStr(item, "sessionOwnerKey") !== undefined ? { sessionOwnerKey: optStr(item, "sessionOwnerKey") } : {}),
      status: str(item, "status") as SessionLifecycleStatus,
      ...(optNum(item, "score") !== undefined ? { score: optNum(item, "score") } : {}),
      ...(optStr(item, "summary") !== undefined ? { summary: optStr(item, "summary") } : {}),
      ...(optNum(item, "completedSteps") !== undefined ? { completedSteps: optNum(item, "completedSteps") } : {}),
      ...(optNum(item, "totalSteps") !== undefined ? { totalSteps: optNum(item, "totalSteps") } : {}),
      startedAt: num(item, "startedAt"),
      ...(optNum(item, "exerciseStartedAt") !== undefined ? { exerciseStartedAt: optNum(item, "exerciseStartedAt") } : {}),
      ...(optNum(item, "completedAt") !== undefined ? { completedAt: optNum(item, "completedAt") } : {}),
      createdAt: num(item, "createdAt"),
      updatedAt: num(item, "updatedAt"),
    };
  },
};

export const LabCompletionEntity = {
  type: "LabCompletion" as const,
  ALL_PK: "COMPLETED_LABS#ALL",
  pk(ownerKey: string): AttributeValue {
    return { S: `COMPLETED_LABS#${ownerKey}` };
  },
  key(ownerKey: string, labId: string): DynamoItem {
    return { PK: { S: `COMPLETED_LABS#${ownerKey}` }, SK: { S: `LAB#${labId}` } };
  },
  toItem(ownerKey: string, labId: string, completedAt: number): DynamoItem {
    return {
      ...LabCompletionEntity.key(ownerKey, labId),
      GSI1PK: { S: LabCompletionEntity.ALL_PK },
      GSI1SK: { S: `LAB#${labId}#${ownerKey}` },
      Type: { S: LabCompletionEntity.type },
      ownerKey: { S: ownerKey },
      labId: { S: labId },
      completedAt: { N: String(completedAt) },
    };
  },
  fromItem(item: DynamoItem): { ownerKey: string; labId: string; completedAt: number } {
    return {
      ownerKey: str(item, "ownerKey"),
      labId: str(item, "labId"),
      completedAt: num(item, "completedAt"),
    };
  },
};

/** In the learner's `LabCompletion` partition, one per completed attempt rather than one per lab. */
export const ExerciseTimeEntity = {
  type: "ExerciseTime" as const,
  ALL_PK: "EXERCISE_TIMES#ALL",
  SK_PREFIX: "TIME#",
  toItem(time: ExerciseTimeRecord): DynamoItem {
    const sk = `${ExerciseTimeEntity.SK_PREFIX}${time.labId}#${time.sessionId}`;
    return {
      PK: LabCompletionEntity.pk(time.ownerKey),
      SK: { S: sk },
      GSI1PK: { S: ExerciseTimeEntity.ALL_PK },
      GSI1SK: { S: sk },
      Type: { S: ExerciseTimeEntity.type },
      ownerKey: { S: time.ownerKey },
      labId: { S: time.labId },
      sessionId: { S: time.sessionId },
      durationMs: { N: String(time.durationMs) },
      completedAt: { N: String(time.completedAt) },
    };
  },
  fromItem(item: DynamoItem): ExerciseTimeRecord {
    return {
      ownerKey: str(item, "ownerKey"),
      labId: str(item, "labId"),
      sessionId: str(item, "sessionId"),
      durationMs: num(item, "durationMs"),
      completedAt: num(item, "completedAt"),
    };
  },
};

export const BootstrapCodeEntity = {
  type: "BootstrapCode" as const,
  key(codeHash: string): DynamoItem {
    return { PK: { S: `BOOTSTRAP#${codeHash}` }, SK: { S: "BOOTSTRAP" } };
  },
  toItem(code: BootstrapCodeRecord): DynamoItem {
    const item: DynamoItem = {
      ...BootstrapCodeEntity.key(code.codeHash),
      Type: { S: BootstrapCodeEntity.type },
      codeId: { S: code._id },
      sessionId: { S: code.sessionId },
      routeId: { S: code.routeId },
      scope: { S: code.scope },
      ownerKey: { S: code.ownerKey },
      codeHash: { S: code.codeHash },
      createdAt: { N: String(code.createdAt) },
      expiresAt: { N: String(code.expiresAt) },
      TTL: { N: String(Math.floor(code.expiresAt / 1000) + TTL_CLEANUP_BUFFER_SECONDS) },
    };
    putOptional(item, "consumedAt", code.consumedAt);
    return item;
  },
  fromItem(item: DynamoItem): BootstrapCodeRecord {
    return {
      _id: str(item, "codeId"),
      sessionId: str(item, "sessionId"),
      routeId: str(item, "routeId"),
      scope: str(item, "scope") as EndpointScope,
      ownerKey: str(item, "ownerKey"),
      codeHash: str(item, "codeHash"),
      createdAt: num(item, "createdAt"),
      expiresAt: num(item, "expiresAt"),
      ...(optNum(item, "consumedAt") !== undefined ? { consumedAt: optNum(item, "consumedAt") } : {}),
    };
  },
};

export const AccessGrantEntity = {
  type: "AccessGrant" as const,
  key(grantId: string): DynamoItem {
    return { PK: { S: `GRANT#${grantId}` }, SK: { S: "GRANT" } };
  },
  gsi1pk(sessionId: string): AttributeValue {
    return { S: `SESSION_GRANTS#${sessionId}` };
  },
  gsi1(grant: Pick<AccessGrantRecord, "_id" | "sessionId" | "status">): DynamoItem {
    if (grant.status !== "active") return {};
    return {
      GSI1PK: AccessGrantEntity.gsi1pk(grant.sessionId),
      GSI1SK: { S: `GRANT#${grant._id}` },
    };
  },
  toItem(grant: AccessGrantRecord): DynamoItem {
    const item: DynamoItem = {
      ...AccessGrantEntity.key(grant._id),
      ...AccessGrantEntity.gsi1(grant),
      Type: { S: AccessGrantEntity.type },
      grantId: { S: grant._id },
      sessionId: { S: grant.sessionId },
      routeId: { S: grant.routeId },
      scope: { S: grant.scope },
      role: { S: grant.role },
      ownerKey: { S: grant.ownerKey },
      verifierHash: { S: grant.verifierHash },
      status: { S: grant.status },
      issuedAt: { N: String(grant.issuedAt) },
      expiresAt: { N: String(grant.expiresAt) },
      TTL: { N: String(Math.floor(grant.expiresAt / 1000) + TTL_CLEANUP_BUFFER_SECONDS) },
    };
    putOptional(item, "lastUsedAt", grant.lastUsedAt);
    putOptional(item, "revokedAt", grant.revokedAt);
    putOptional(item, "revokedReason", grant.revokedReason);
    return item;
  },
  fromItem(item: DynamoItem): AccessGrantRecord {
    return {
      _id: str(item, "grantId"),
      sessionId: str(item, "sessionId"),
      routeId: str(item, "routeId"),
      scope: str(item, "scope") as EndpointScope,
      role: "owner",
      ownerKey: str(item, "ownerKey"),
      verifierHash: str(item, "verifierHash"),
      status: str(item, "status") as "active" | "revoked" | "expired",
      issuedAt: num(item, "issuedAt"),
      ...(optNum(item, "lastUsedAt") !== undefined ? { lastUsedAt: optNum(item, "lastUsedAt") } : {}),
      expiresAt: num(item, "expiresAt"),
      ...(optNum(item, "revokedAt") !== undefined ? { revokedAt: optNum(item, "revokedAt") } : {}),
      ...(optStr(item, "revokedReason") !== undefined ? { revokedReason: optStr(item, "revokedReason") } : {}),
    };
  },
};

export const LeaseEntity = {
  type: "Lease" as const,
  key(name: string): DynamoItem {
    return { PK: { S: `LEASE#${name}` }, SK: { S: "LEASE" } };
  },
  fromItem(item: DynamoItem): LeaseRecord {
    return {
      name: str(item, "name"),
      holder: str(item, "holder"),
      generation: optNum(item, "generation") ?? 1,
      expiresAt: num(item, "expiresAt"),
      updatedAt: num(item, "updatedAt"),
    };
  },
};

export const RunnerHeartbeatEntity = {
  type: "RunnerHeartbeat" as const,
  pk(runner: "kubernetes"): AttributeValue {
    return { S: `RUNNER#${runner}` };
  },
  key(runner: "kubernetes", runnerId: string): DynamoItem {
    return { PK: { S: `RUNNER#${runner}` }, SK: { S: `HEARTBEAT#${runnerId}` } };
  },
  toItem(hb: RunnerHeartbeatRecord): DynamoItem {
    const item: DynamoItem = {
      ...RunnerHeartbeatEntity.key(hb.runner, hb.runnerId),
      Type: { S: RunnerHeartbeatEntity.type },
      runner: { S: hb.runner },
      runnerId: { S: hb.runnerId },
      pollMs: { N: String(hb.pollMs) },
      lastSeenAt: { N: String(hb.lastSeenAt) },
      createdAt: { N: String(hb.createdAt) },
      updatedAt: { N: String(hb.updatedAt) },
    };
    putOptional(item, "pid", hb.pid);
    putOptional(item, "hostname", hb.hostname);
    return item;
  },
  fromItem(item: DynamoItem): RunnerHeartbeatRecord {
    return {
      runner: "kubernetes",
      runnerId: str(item, "runnerId"),
      pollMs: num(item, "pollMs"),
      ...(optNum(item, "pid") !== undefined ? { pid: optNum(item, "pid") } : {}),
      ...(optStr(item, "hostname") !== undefined ? { hostname: optStr(item, "hostname") } : {}),
      lastSeenAt: num(item, "lastSeenAt"),
      createdAt: num(item, "createdAt"),
      updatedAt: num(item, "updatedAt"),
    };
  },
};
