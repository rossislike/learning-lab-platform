import { randomUUID } from "node:crypto";
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type AttributeValue,
  type QueryCommandInput,
  type TransactWriteItem,
  type UpdateItemCommandInput,
  type UpdateItemCommandOutput,
} from "@aws-sdk/client-dynamodb";
import type { SessionLifecycleStatus } from "../../domain/sessionLifecycle.ts";
import type {
  AccessGrantRecord,
  AreaRecord,
  BootstrapCodeRecord,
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
} from "../../domain/types.ts";
import type {
  ConsumeBootstrapResult,
  ControlPlaneRepository,
  SessionAdmissionResult,
} from "../../ports/repository.ts";
import {
  AccessGrantEntity,
  ActiveApprovalPointerEntity,
  ActiveOwnerLockEntity,
  ActiveSessionQuotaEntity,
  ApprovalEntity,
  AreaEntity,
  BootstrapCodeEntity,
  ExerciseTimeEntity,
  LabCompletionEntity,
  LabEntity,
  LabSlugEntity,
  LeaseEntity,
  ProgressEntity,
  RouteEntity,
  RunnerHeartbeatEntity,
  SessionEntity,
  SessionEventEntity,
  SessionStepEntity,
  toAttr,
  UserEntity,
  type DynamoItem,
} from "./entities/index.ts";
import { GSI1_NAME, GSI2_NAME, GSI3_NAME } from "./tableSchema.ts";
import { cancellationReasons, withWriteRetry, type Sleep } from "./writeRetry.ts";

function isConditionalFailure(error: unknown): boolean {
  return (error as { name?: string })?.name === "ConditionalCheckFailedException";
}

/** True when a cancelled transaction failed the condition of one of the items at `indexes` (default: any). */
function conditionFailed(error: unknown, indexes?: number[]): boolean {
  const reasons = cancellationReasons(error) ?? [];
  return reasons.some(
    (reason, index) => reason.Code === "ConditionalCheckFailed" && (!indexes || indexes.includes(index)),
  );
}

export class DynamoDbControlPlaneRepository implements ControlPlaneRepository {
  private readonly client: DynamoDBClient;
  private readonly tableName: string;
  private readonly sleep: Sleep | undefined;

  constructor({ client, tableName, sleep }: { client: DynamoDBClient; tableName: string; sleep?: Sleep }) {
    this.client = client;
    this.tableName = tableName;
    this.sleep = sleep;
  }

  /**
   * Every attempt carries the same ClientRequestToken, so an attempt whose
   * response was lost is not applied a second time.
   */
  private async transactWrite(transactItems: TransactWriteItem[]): Promise<void> {
    const command = { TransactItems: transactItems, ClientRequestToken: randomUUID() };
    await withWriteRetry(() => this.client.send(new TransactWriteItemsCommand(command)), this.sleep);
  }

  private async updateItem(input: Omit<UpdateItemCommandInput, "TableName">): Promise<UpdateItemCommandOutput> {
    const command = { ...input, TableName: this.tableName };
    return await withWriteRetry(() => this.client.send(new UpdateItemCommand(command)), this.sleep);
  }

  private async queryAll(input: Omit<QueryCommandInput, "TableName">, maxItems?: number): Promise<DynamoItem[]> {
    const items: DynamoItem[] = [];
    let exclusiveStartKey: Record<string, AttributeValue> | undefined;
    for (;;) {
      const remaining = maxItems !== undefined ? maxItems - items.length : undefined;
      if (remaining !== undefined && remaining <= 0) break;
      const resp = await this.client.send(
        new QueryCommand({
          ...input,
          TableName: this.tableName,
          ...(remaining !== undefined ? { Limit: remaining } : {}),
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }),
      );
      if (resp.Items) items.push(...resp.Items);
      if (!resp.LastEvaluatedKey) break;
      exclusiveStartKey = resp.LastEvaluatedKey;
    }
    return maxItems !== undefined ? items.slice(0, maxItems) : items;
  }

  // --- Users ----------------------------------------------------------------

  async upsertUser(input: {
    tokenIdentifier: string;
    subject: string;
    displayName: string;
    email?: string;
    imageUrl?: string;
    timestamp: number;
    newUserId: string;
  }): Promise<UserRecord> {
    const gsi1 = UserEntity.gsi1(input.subject, input.tokenIdentifier);
    const gsi2 = UserEntity.gsi2(input.email, input.tokenIdentifier);
    const sets = [
      "#type = :type",
      "userId = if_not_exists(userId, :newUserId)",
      "subject = :subject",
      "tokenIdentifier = :tokenIdentifier",
      "displayName = :displayName",
      "GSI1PK = :gsi1pk",
      "GSI1SK = :gsi1sk",
      "createdAt = if_not_exists(createdAt, :ts)",
      "updatedAt = :ts",
      "lastSeenAt = :ts",
    ];
    const names: Record<string, string> = { "#type": "Type" };
    const values: Record<string, AttributeValue> = {
      ":type": { S: UserEntity.type },
      ":newUserId": { S: input.newUserId },
      ":subject": { S: input.subject },
      ":tokenIdentifier": { S: input.tokenIdentifier },
      ":displayName": { S: input.displayName },
      ":gsi1pk": gsi1.GSI1PK,
      ":gsi1sk": gsi1.GSI1SK,
      ":ts": { N: String(input.timestamp) },
    };

    // Claims missing from this sign-in (an unverified email, no ID token) leave
    // the stored values alone rather than erasing them.
    if (input.email) {
      sets.push("email = :email", "GSI2PK = :gsi2pk", "GSI2SK = :gsi2sk");
      values[":email"] = { S: input.email };
      values[":gsi2pk"] = gsi2.GSI2PK;
      values[":gsi2sk"] = gsi2.GSI2SK;
    }
    if (input.imageUrl) {
      sets.push("imageUrl = :imageUrl");
      values[":imageUrl"] = { S: input.imageUrl };
    }

    const resp = await this.updateItem({
      Key: UserEntity.key(input.tokenIdentifier),
      UpdateExpression: `SET ${sets.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: "ALL_NEW",
    });
    return UserEntity.fromItem(resp.Attributes!);
  }

  async getUserByTokenIdentifier(tokenIdentifier: string): Promise<UserRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: UserEntity.key(tokenIdentifier),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? UserEntity.fromItem(resp.Item) : null;
  }

  async listUsersBySubject(subject: string): Promise<UserRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI1_NAME,
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": UserEntity.gsi1pk(subject) },
    });
    return items.map(UserEntity.fromItem);
  }

  async listUsersByEmail(email: string): Promise<UserRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI2_NAME,
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: { ":pk": UserEntity.gsi2pk(email) },
    });
    return items.map(UserEntity.fromItem);
  }

  async setUserRole(
    tokenIdentifier: string,
    role: "operator" | undefined,
    timestamp: number,
  ): Promise<UserRecord | null> {
    try {
      const resp = await this.updateItem({
        Key: UserEntity.key(tokenIdentifier),
        ConditionExpression: "attribute_exists(PK)",
        UpdateExpression: role
          ? "SET #role = :role, updatedAt = :ts"
          : "SET updatedAt = :ts REMOVE #role",
        ExpressionAttributeNames: { "#role": "role" },
        ExpressionAttributeValues: {
          ":ts": { N: String(timestamp) },
          ...(role ? { ":role": { S: role } } : {}),
        },
        ReturnValues: "ALL_NEW",
      });
      return resp.Attributes ? UserEntity.fromItem(resp.Attributes) : null;
    } catch (error) {
      if (isConditionalFailure(error)) return null;
      throw error;
    }
  }

  // --- Catalog --------------------------------------------------------------

  async listAreas(): Promise<AreaRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI1_NAME,
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": { S: AreaEntity.CATALOG_PK } },
      ScanIndexForward: true,
    });
    return items.map(AreaEntity.fromItem);
  }

  async getAreaBySlug(slug: string): Promise<AreaRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: AreaEntity.key(slug),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? AreaEntity.fromItem(resp.Item) : null;
  }

  async upsertArea(
    area: Omit<AreaRecord, "_id" | "createdAt"> & { _id?: string; createdAt?: number },
  ): Promise<AreaRecord> {
    const existing = await this.getAreaBySlug(area.slug);
    const record: AreaRecord = {
      _id: existing?._id ?? area._id ?? area.slug,
      slug: area.slug,
      title: area.title,
      summary: area.summary,
      displayOrder: area.displayOrder,
      createdAt: existing?.createdAt ?? area.createdAt ?? area.updatedAt,
      updatedAt: area.updatedAt,
    };
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: AreaEntity.toItem(record),
      }),
    );
    return record;
  }

  async listActiveLabs(): Promise<LabRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI1_NAME,
      KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": { S: LabEntity.CATALOG_PK },
        ":prefix": { S: "ACTIVE#" },
      },
      ScanIndexForward: false,
    });
    return items.map(LabEntity.fromItem);
  }

  async listAllLabs(): Promise<LabRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI1_NAME,
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": { S: LabEntity.CATALOG_PK } },
    });
    return items.map(LabEntity.fromItem);
  }

  async listActiveLabsByArea(area: string): Promise<LabRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI2_NAME,
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: { ":pk": LabEntity.gsi2pk(area) },
      ScanIndexForward: true,
    });
    return items.map(LabEntity.fromItem);
  }

  async getLabById(labId: string): Promise<LabRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: LabEntity.key(labId),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? LabEntity.fromItem(resp.Item) : null;
  }

  async getLabBySlug(slug: string): Promise<LabRecord | null> {
    const slugResp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: LabSlugEntity.key(slug),
        ConsistentRead: true,
      }),
    );
    if (!slugResp.Item) return null;
    const { labId } = LabSlugEntity.fromItem(slugResp.Item);
    return await this.getLabById(labId);
  }

  async upsertLabBySlug(
    input: Omit<LabRecord, "_id" | "createdAt"> & { newLabId: string; timestamp: number },
  ): Promise<LabRecord> {
    const { newLabId, timestamp, ...fields } = input;
    const existing = await this.getLabBySlug(input.slug);
    if (existing) {
      const record: LabRecord = {
        ...fields,
        _id: existing._id,
        createdAt: existing.createdAt,
        updatedAt: timestamp,
      };
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: LabEntity.toItem(record),
        }),
      );
      return record;
    }

    const record: LabRecord = {
      ...fields,
      _id: newLabId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await this.transactWrite([
      {
        Put: {
          TableName: this.tableName,
          Item: LabSlugEntity.toItem(record.slug, record._id),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: LabEntity.toItem(record),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
    ]);
    return record;
  }

  async archiveLab(labId: string, timestamp: number): Promise<void> {
    const gsi1 = LabEntity.gsi1("archived", labId);
    await this.updateItem({
      Key: LabEntity.key(labId),
      ConditionExpression: "attribute_exists(PK)",
      UpdateExpression: "SET #status = :archived, updatedAt = :ts, GSI1PK = :gsi1pk, GSI1SK = :gsi1sk REMOVE GSI2PK, GSI2SK",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":archived": { S: "archived" },
        ":ts": { N: String(timestamp) },
        ":gsi1pk": gsi1.GSI1PK,
        ":gsi1sk": gsi1.GSI1SK,
      },
    });
  }

  // --- Scenario Artifact Approvals ------------------------------------------

  async listActiveApprovals(labId: string, environment: "dev"): Promise<ScenarioArtifactApprovalRecord[]> {
    // The base partition, not GSI1: an approval made a moment ago must be seen.
    const items = await this.queryAll({
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": ApprovalEntity.pk(labId),
        ":prefix": ApprovalEntity.skPrefix(environment),
      },
      ConsistentRead: true,
    });
    return items.map(ApprovalEntity.fromItem).filter((approval) => approval.status === "active");
  }

  async replaceActiveApprovals(input: {
    supersedeIds: string[];
    labId: string;
    environment: "dev";
    newApproval: ScenarioArtifactApprovalRecord;
    timestamp: number;
  }): Promise<boolean> {
    const transactItems: TransactWriteItem[] = input.supersedeIds.map((approvalId) => ({
      Update: {
        TableName: this.tableName,
        Key: ApprovalEntity.key(input.labId, input.environment, approvalId),
        ConditionExpression: "#status = :active",
        UpdateExpression: "SET #status = :superseded, supersededAt = :ts REMOVE GSI1PK, GSI1SK",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":active": { S: "active" },
          ":superseded": { S: "superseded" },
          ":ts": { N: String(input.timestamp) },
        },
      },
    }));
    const superseded = Object.fromEntries(input.supersedeIds.map((id, index) => [`:prev${index}`, { S: id }]));
    transactItems.push(
      {
        Put: {
          TableName: this.tableName,
          Item: ApprovalEntity.toItem(input.newApproval),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: ActiveApprovalPointerEntity.toItem(input.newApproval),
          ...(input.supersedeIds.length > 0
            ? {
                ConditionExpression: `attribute_not_exists(PK) OR approvalId IN (${Object.keys(superseded).join(", ")})`,
                ExpressionAttributeValues: superseded,
              }
            : { ConditionExpression: "attribute_not_exists(PK)" }),
        },
      },
    );
    try {
      await this.transactWrite(transactItems);
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  }

  // --- Sessions -------------------------------------------------------------

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: SessionEntity.key(sessionId),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? SessionEntity.fromItem(resp.Item) : null;
  }

  async listSessionsByOwner(ownerKey: string, limit: number): Promise<SessionRecord[]> {
    const items = await this.queryAll(
      {
        IndexName: GSI1_NAME,
        KeyConditionExpression: "GSI1PK = :pk",
        ExpressionAttributeValues: { ":pk": SessionEntity.gsi1pk(ownerKey) },
        ScanIndexForward: false,
      },
      limit,
    );
    return items.map(SessionEntity.fromItem);
  }

  async listAllSessions(limit: number): Promise<SessionRecord[]> {
    const items = await this.queryAll(
      {
        IndexName: GSI3_NAME,
        KeyConditionExpression: "GSI3PK = :pk",
        ExpressionAttributeValues: { ":pk": { S: SessionEntity.ALL_SESSIONS_PK } },
        ScanIndexForward: false,
      },
      limit,
    );
    return items.map(SessionEntity.fromItem);
  }

  async listActiveSessions(): Promise<SessionRecord[]> {
    const items = await this.queryAll({
      IndexName: GSI2_NAME,
      KeyConditionExpression: "GSI2PK = :pk",
      ExpressionAttributeValues: { ":pk": { S: SessionEntity.WORK_ACTIVE_PK } },
      ScanIndexForward: true,
    });
    return items.map(SessionEntity.fromItem);
  }

  async listUncleanedTerminalSessions(limit: number): Promise<SessionRecord[]> {
    const items = await this.queryAll(
      {
        IndexName: GSI2_NAME,
        KeyConditionExpression: "GSI2PK = :pk",
        ExpressionAttributeValues: { ":pk": { S: SessionEntity.WORK_CLEANUP_PK } },
        ScanIndexForward: true,
      },
      limit,
    );
    return items.map(SessionEntity.fromItem);
  }

  async getSessionWithEvents(
    sessionId: string,
    eventLimit: number,
  ): Promise<{ session: SessionRecord | null; events: SessionEventRecord[] }> {
    // Single item-collection Query: SK <= "SESSION" descending returns
    // SESSION, PROGRESS (skipped), and newest #EVENT# items in one call.
    const items = await this.queryAll(
      {
        KeyConditionExpression: "PK = :pk AND SK <= :sk",
        ExpressionAttributeValues: {
          ":pk": SessionEntity.pk(sessionId),
          ":sk": { S: "SESSION" },
        },
        ScanIndexForward: false,
        ConsistentRead: true,
      },
      eventLimit + 2,
    );
    let session: SessionRecord | null = null;
    const events: SessionEventRecord[] = [];
    for (const item of items) {
      const type = item.Type?.S;
      if (type === SessionEntity.type) session = SessionEntity.fromItem(item);
      else if (type === SessionEventEntity.type && events.length < eventLimit) {
        events.push(SessionEventEntity.fromItem(item));
      }
    }
    return { session, events };
  }

  async requestSessionAtomic(input: {
    session: SessionRecord;
    progress: ProgressRecord;
    event: SessionEventRecord;
    maxActiveSessions: number;
  }): Promise<SessionAdmissionResult> {
    const ownerKey = input.session.sessionOwnerKey!;
    const transactItems: TransactWriteItem[] = [
      // Index 0: per-owner active session uniqueness lock
      {
        Put: {
          TableName: this.tableName,
          Item: ActiveOwnerLockEntity.toItem(ownerKey, input.session._id, input.session.createdAt),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      // Index 1: global active-session quota counter
      {
        Update: {
          TableName: this.tableName,
          Key: ActiveSessionQuotaEntity.key(),
          ConditionExpression: "attribute_not_exists(PK) OR #count < :max",
          UpdateExpression: "SET #type = :type, #count = if_not_exists(#count, :zero) + :one, updatedAt = :ts",
          ExpressionAttributeNames: { "#type": "Type", "#count": "activeCount" },
          ExpressionAttributeValues: {
            ":type": { S: ActiveSessionQuotaEntity.type },
            ":zero": { N: "0" },
            ":one": { N: "1" },
            ":max": { N: String(input.maxActiveSessions) },
            ":ts": { N: String(input.session.createdAt) },
          },
        },
      },
      // Index 2: session item
      {
        Put: {
          TableName: this.tableName,
          Item: SessionEntity.toItem(input.session),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      // Index 3: progress record
      {
        Put: {
          TableName: this.tableName,
          Item: ProgressEntity.toItem(input.progress),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      // Index 4: initial event
      {
        Put: {
          TableName: this.tableName,
          Item: SessionEventEntity.toItem(input.event),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
    ];

    try {
      await this.transactWrite(transactItems);
      return { ok: true, sessionId: input.session._id };
    } catch (error) {
      if (conditionFailed(error, [0])) return { ok: false, reason: "owner-active" };
      if (conditionFailed(error, [1])) return { ok: false, reason: "quota-reached" };
      throw error;
    }
  }

  private buildSessionUpdate(
    sessionId: string,
    expectedStatus: SessionLifecycleStatus,
    patch: Partial<SessionRecord>,
    clearFields: Array<"agentTokenHash" | "agentTokenExpiresAt"> = [],
    removeFromWorkQueue = false,
  ): TransactWriteItem {
    const sets: string[] = [];
    const removes: string[] = [];
    const names: Record<string, string> = { "#status": "status" };
    const values: Record<string, AttributeValue> = { ":expectedStatus": { S: expectedStatus } };

    let idx = 0;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || k === "_id") continue;
      const nameKey = k === "status" ? "#status" : `#f${idx}`;
      const valKey = `:v${idx}`;
      names[nameKey] = k;
      values[valKey] = toAttr(v);
      sets.push(`${nameKey} = ${valKey}`);
      idx += 1;
    }

    for (const field of clearFields) {
      removes.push(field);
    }

    const nextStatus = patch.status ?? expectedStatus;
    const nextUpdatedAt = patch.updatedAt ?? Date.now();
    if (removeFromWorkQueue) {
      removes.push("GSI2PK", "GSI2SK");
    } else if (patch.status !== undefined || patch.updatedAt !== undefined) {
      const gsi2 = SessionEntity.gsi2({
        _id: sessionId,
        status: nextStatus,
        updatedAt: nextUpdatedAt,
        cleanedAt: patch.cleanedAt,
      });
      if (gsi2.GSI2PK && gsi2.GSI2SK) {
        sets.push("GSI2PK = :gsi2pk", "GSI2SK = :gsi2sk");
        values[":gsi2pk"] = gsi2.GSI2PK;
        values[":gsi2sk"] = gsi2.GSI2SK;
      } else {
        removes.push("GSI2PK", "GSI2SK");
      }
    }

    return {
      Update: {
        TableName: this.tableName,
        Key: SessionEntity.key(sessionId),
        ConditionExpression: "attribute_exists(PK) AND #status = :expectedStatus",
        UpdateExpression: `${sets.length ? `SET ${sets.join(", ")}` : ""}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`.trim(),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      },
    };
  }

  async transitionSession(input: {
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
  }): Promise<boolean> {
    const transactItems: TransactWriteItem[] = [
      this.buildSessionUpdate(
        input.sessionId,
        input.expectedStatus,
        input.patch,
        input.clearFields,
        input.removeFromWorkQueue,
      ),
    ];
    const guards = [0];

    if (input.requiredLease) {
      guards.push(transactItems.length);
      transactItems.push({
        ConditionCheck: {
          TableName: this.tableName,
          Key: LeaseEntity.key(input.requiredLease.name),
          ConditionExpression: "#holder = :leaseHolder",
          ExpressionAttributeNames: { "#holder": "holder" },
          ExpressionAttributeValues: { ":leaseHolder": { S: input.requiredLease.holder } },
        },
      });
    }

    if (input.releaseActiveSlot) {
      transactItems.push(
        {
          Delete: {
            TableName: this.tableName,
            Key: ActiveOwnerLockEntity.key(input.releaseActiveSlot.ownerKey),
            ConditionExpression: "sessionId = :sid",
            ExpressionAttributeValues: { ":sid": { S: input.sessionId } },
          },
        },
        {
          Update: {
            TableName: this.tableName,
            Key: ActiveSessionQuotaEntity.key(),
            ConditionExpression: "#count > :zero",
            UpdateExpression: "SET #count = #count - :one, updatedAt = :ts",
            ExpressionAttributeNames: { "#count": "activeCount" },
            ExpressionAttributeValues: {
              ":zero": { N: "0" },
              ":one": { N: "1" },
              ":ts": { N: String(input.patch.updatedAt ?? Date.now()) },
            },
          },
        },
      );
    }

    if (input.routeUpdate) {
      transactItems.push({
        Put: {
          TableName: this.tableName,
          Item: RouteEntity.toItem(input.routeUpdate),
        },
      });
    }

    if (input.progressPatch) {
      const sets: string[] = [];
      const names: Record<string, string> = {};
      const values: Record<string, AttributeValue> = {};
      let i = 0;
      for (const [k, v] of Object.entries(input.progressPatch)) {
        if (v === undefined) continue;
        names[`#p${i}`] = k;
        values[`:p${i}`] = toAttr(v);
        sets.push(`#p${i} = :p${i}`);
        i += 1;
      }
      if (sets.length > 0) {
        transactItems.push({
          Update: {
            TableName: this.tableName,
            Key: ProgressEntity.key(input.sessionId),
            ConditionExpression: "attribute_exists(PK)",
            UpdateExpression: `SET ${sets.join(", ")}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
        });
      }
    }

    if (input.event) {
      transactItems.push({
        Put: {
          TableName: this.tableName,
          Item: SessionEventEntity.toItem(input.event),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      });
    }

    try {
      await this.transactWrite(transactItems);
      return true;
    } catch (error) {
      if (conditionFailed(error, guards)) return false;
      throw error;
    }
  }

  async updateSessionMetadata(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    patch: Partial<SessionRecord>;
    routeUpdate?: RouteRecord;
  }): Promise<boolean> {
    return await this.transitionSession({
      sessionId: input.sessionId,
      expectedStatus: input.expectedStatus,
      patch: input.patch,
      routeUpdate: input.routeUpdate,
    });
  }

  async appendSessionEvent(event: SessionEventRecord): Promise<void> {
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: SessionEventEntity.toItem(event),
      }),
    );
  }

  // --- Steps & Progress -----------------------------------------------------

  async getSessionAndSteps(
    sessionId: string,
  ): Promise<{ session: SessionRecord | null; steps: SessionStepRecord[] }> {
    const items = await this.queryAll({
      KeyConditionExpression: "PK = :pk AND SK >= :sk",
      ExpressionAttributeValues: {
        ":pk": SessionEntity.pk(sessionId),
        ":sk": { S: "SESSION" },
      },
      ScanIndexForward: true,
      ConsistentRead: true,
    });
    let session: SessionRecord | null = null;
    const steps: SessionStepRecord[] = [];
    for (const item of items) {
      if (item.Type?.S === SessionEntity.type) session = SessionEntity.fromItem(item);
      else if (item.Type?.S === SessionStepEntity.type) steps.push(SessionStepEntity.fromItem(item));
    }
    return { session, steps };
  }

  async saveStepNavigation(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    expectedStep: number | undefined;
    currentStep: number;
    timestamp: number;
    startsExercise: boolean;
    progressPatch: {
      completedSteps: number;
      totalSteps: number;
      complete: boolean;
      updatedAt: number;
    };
    completion?: { ownerKey: string; labId: string; completedAt: number };
    exerciseTime?: ExerciseTimeRecord;
  }): Promise<boolean> {
    // The first START and the first completion win: going back or finishing
    // again never moves the exercise timer.
    const startTimer = (now: string) =>
      input.startsExercise ? `, exerciseStartedAt = if_not_exists(exerciseStartedAt, ${now})` : "";
    const stopTimer = (now: string) =>
      input.progressPatch.complete ? `, completedAt = if_not_exists(completedAt, ${now})` : "";
    const transactItems: TransactWriteItem[] = [
      {
        Update: {
          TableName: this.tableName,
          Key: SessionEntity.key(input.sessionId),
          ConditionExpression: `attribute_exists(PK) AND #status = :expectedStatus AND ${
            input.expectedStep === undefined ? "attribute_not_exists(currentStep)" : "currentStep = :expectedStep"
          }`,
          UpdateExpression: `SET currentStep = :step, updatedAt = :ts${startTimer(":ts")}${stopTimer(":ts")}`,
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":expectedStatus": { S: input.expectedStatus },
            ...(input.expectedStep !== undefined ? { ":expectedStep": { N: String(input.expectedStep) } } : {}),
            ":step": { N: String(input.currentStep) },
            ":ts": { N: String(input.timestamp) },
          },
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: ProgressEntity.key(input.sessionId),
          ConditionExpression: "attribute_exists(PK)",
          UpdateExpression: `SET completedSteps = :cs, totalSteps = :tsCount, updatedAt = :now${startTimer(":now")}${stopTimer(":now")}`,
          ExpressionAttributeValues: {
            ":cs": { N: String(input.progressPatch.completedSteps) },
            ":tsCount": { N: String(input.progressPatch.totalSteps) },
            ":now": { N: String(input.progressPatch.updatedAt) },
          },
        },
      },
    ];

    if (input.completion) {
      transactItems.push({
        Put: {
          TableName: this.tableName,
          Item: LabCompletionEntity.toItem(
            input.completion.ownerKey,
            input.completion.labId,
            input.completion.completedAt,
          ),
        },
      });
    }

    if (input.exerciseTime) {
      transactItems.push({
        Put: { TableName: this.tableName, Item: ExerciseTimeEntity.toItem(input.exerciseTime) },
      });
    }

    try {
      await this.transactWrite(transactItems);
      return true;
    } catch (error) {
      if (conditionFailed(error, [0])) return false;
      throw error;
    }
  }

  async saveStepResult(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    expectedTokenHash: string;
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
  }): Promise<boolean> {
    const transactItems: TransactWriteItem[] = [
      {
        Put: {
          TableName: this.tableName,
          Item: SessionStepEntity.toItem(input.step),
          ...(input.expectedAttempts === undefined
            ? { ConditionExpression: "attribute_not_exists(attempts)" }
            : {
                ConditionExpression: "attempts = :expectedAttempts",
                ExpressionAttributeValues: { ":expectedAttempts": { N: String(input.expectedAttempts) } },
              }),
        },
      },
      {
        ConditionCheck: {
          TableName: this.tableName,
          Key: SessionEntity.key(input.sessionId),
          ConditionExpression: "#status = :expectedStatus AND agentTokenHash = :expectedTokenHash",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":expectedStatus": { S: input.expectedStatus },
            ":expectedTokenHash": { S: input.expectedTokenHash },
          },
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: SessionEventEntity.toItem(input.event),
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
      {
        Update: {
          TableName: this.tableName,
          Key: ProgressEntity.key(input.sessionId),
          ConditionExpression: "attribute_exists(PK)",
          UpdateExpression: input.progressPatch.complete
            ? "SET completedSteps = :cs, totalSteps = :tsCount, completedAt = if_not_exists(completedAt, :now), updatedAt = :now"
            : "SET completedSteps = :cs, totalSteps = :tsCount, updatedAt = :now",
          ExpressionAttributeValues: {
            ":cs": { N: String(input.progressPatch.completedSteps) },
            ":tsCount": { N: String(input.progressPatch.totalSteps) },
            ":now": { N: String(input.progressPatch.updatedAt) },
          },
        },
      },
    ];

    if (input.completion) {
      transactItems.push({
        Put: {
          TableName: this.tableName,
          Item: LabCompletionEntity.toItem(
            input.completion.ownerKey,
            input.completion.labId,
            input.completion.completedAt,
          ),
        },
      });
    }

    try {
      await this.transactWrite(transactItems);
      return true;
    } catch (error) {
      if (conditionFailed(error, [0, 1])) return false;
      throw error;
    }
  }

  async listCompletedLabIds(ownerKey: string | null): Promise<string[]> {
    if (ownerKey !== null) {
      const items = await this.queryAll({
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": LabCompletionEntity.pk(ownerKey),
          ":prefix": { S: "LAB#" },
        },
      });
      return items.map((item) => LabCompletionEntity.fromItem(item).labId);
    }

    const items = await this.queryAll({
      IndexName: GSI1_NAME,
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": { S: LabCompletionEntity.ALL_PK } },
    });
    return [...new Set(items.map((item) => LabCompletionEntity.fromItem(item).labId))];
  }

  async listExerciseTimes(ownerKey: string | null): Promise<ExerciseTimeRecord[]> {
    const items = await this.queryAll(
      ownerKey !== null
        ? {
            KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
            ExpressionAttributeValues: {
              ":pk": LabCompletionEntity.pk(ownerKey),
              ":prefix": { S: ExerciseTimeEntity.SK_PREFIX },
            },
            // The finish page asks right after the completion was written.
            ConsistentRead: true,
          }
        : {
            IndexName: GSI1_NAME,
            KeyConditionExpression: "GSI1PK = :pk",
            ExpressionAttributeValues: { ":pk": { S: ExerciseTimeEntity.ALL_PK } },
          },
    );
    return items.map(ExerciseTimeEntity.fromItem);
  }

  async getProgressBySession(sessionId: string): Promise<ProgressRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: ProgressEntity.key(sessionId),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? ProgressEntity.fromItem(resp.Item) : null;
  }

  // --- Workspace Access -----------------------------------------------------

  async createBootstrapCodes(input: {
    codes: BootstrapCodeRecord[];
    event: SessionEventRecord;
  }): Promise<void> {
    const transactItems: TransactWriteItem[] = input.codes.map((code) => ({
      Put: {
        TableName: this.tableName,
        Item: BootstrapCodeEntity.toItem(code),
        ConditionExpression: "attribute_not_exists(PK)",
      },
    }));
    transactItems.push({
      Put: {
        TableName: this.tableName,
        Item: SessionEventEntity.toItem(input.event),
        ConditionExpression: "attribute_not_exists(PK)",
      },
    });
    await this.transactWrite(transactItems);
  }

  async getBootstrapCodeByHash(codeHash: string): Promise<BootstrapCodeRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: BootstrapCodeEntity.key(codeHash),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? BootstrapCodeEntity.fromItem(resp.Item) : null;
  }

  async consumeBootstrapAtomic(input: {
    codeHash: string;
    consumedAt: number;
    grant: AccessGrantRecord;
    event: SessionEventRecord;
  }): Promise<ConsumeBootstrapResult> {
    try {
      await this.transactWrite([
        {
          Update: {
            TableName: this.tableName,
            Key: BootstrapCodeEntity.key(input.codeHash),
            ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(consumedAt)",
            UpdateExpression: "SET consumedAt = :ts",
            ExpressionAttributeValues: { ":ts": { N: String(input.consumedAt) } },
          },
        },
        {
          Put: {
            TableName: this.tableName,
            Item: AccessGrantEntity.toItem(input.grant),
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
        {
          Put: {
            TableName: this.tableName,
            Item: SessionEventEntity.toItem(input.event),
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
      ]);
      return { ok: true };
    } catch (error) {
      if (conditionFailed(error, [0])) return { ok: false, reason: "already-consumed" };
      throw error;
    }
  }

  async getAccessGrant(grantId: string): Promise<AccessGrantRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: AccessGrantEntity.key(grantId),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? AccessGrantEntity.fromItem(resp.Item) : null;
  }

  async revokeAccessGrant(grantId: string, reason: string, timestamp: number): Promise<boolean> {
    try {
      await this.updateItem({
        Key: AccessGrantEntity.key(grantId),
        ConditionExpression: "attribute_exists(PK) AND #status = :active",
        UpdateExpression: "SET #status = :revoked, revokedAt = :ts, revokedReason = :reason REMOVE GSI1PK, GSI1SK",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":active": { S: "active" },
          ":revoked": { S: "revoked" },
          ":ts": { N: String(timestamp) },
          ":reason": { S: reason },
        },
      });
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  async revokeAllActiveGrantsForSession(
    sessionId: string,
    reason: string,
    timestamp: number,
  ): Promise<number> {
    const items = await this.queryAll({
      IndexName: GSI1_NAME,
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": AccessGrantEntity.gsi1pk(sessionId) },
    });
    let revoked = 0;
    for (const item of items) {
      const grant = AccessGrantEntity.fromItem(item);
      if (await this.revokeAccessGrant(grant._id, reason, timestamp)) {
        revoked += 1;
      }
    }
    return revoked;
  }

  async getRoute(routeId: string): Promise<RouteRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: RouteEntity.key(routeId),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? RouteEntity.fromItem(resp.Item) : null;
  }

  // --- Runners & Leases -----------------------------------------------------

  async upsertRunnerHeartbeat(heartbeat: RunnerHeartbeatRecord): Promise<RunnerHeartbeatRecord> {
    await this.updateItem({
      Key: RunnerHeartbeatEntity.key(heartbeat.runner, heartbeat.runnerId),
      UpdateExpression:
        "SET #type = :type, runner = :runner, runnerId = :runnerId, pollMs = :pollMs, lastSeenAt = :ts, updatedAt = :ts, createdAt = if_not_exists(createdAt, :ts)" +
        (heartbeat.pid !== undefined ? ", pid = :pid" : "") +
        (heartbeat.hostname !== undefined ? ", hostname = :hostname" : ""),
      ExpressionAttributeNames: { "#type": "Type" },
      ExpressionAttributeValues: {
        ":type": { S: RunnerHeartbeatEntity.type },
        ":runner": { S: heartbeat.runner },
        ":runnerId": { S: heartbeat.runnerId },
        ":pollMs": { N: String(heartbeat.pollMs) },
        ":ts": { N: String(heartbeat.lastSeenAt) },
        ...(heartbeat.pid !== undefined ? { ":pid": { N: String(heartbeat.pid) } } : {}),
        ...(heartbeat.hostname !== undefined ? { ":hostname": { S: heartbeat.hostname } } : {}),
      },
    });
    return heartbeat;
  }

  async listRunnerHeartbeats(runner: "kubernetes"): Promise<RunnerHeartbeatRecord[]> {
    const items = await this.queryAll({
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": RunnerHeartbeatEntity.pk(runner),
        ":prefix": { S: "HEARTBEAT#" },
      },
      ConsistentRead: true,
    });
    return items.map(RunnerHeartbeatEntity.fromItem);
  }

  async getLease(name: string): Promise<LeaseRecord | null> {
    const resp = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: LeaseEntity.key(name),
        ConsistentRead: true,
      }),
    );
    return resp.Item ? LeaseEntity.fromItem(resp.Item) : null;
  }

  async acquireLease(input: {
    name: string;
    holder: string;
    now: number;
    expiresAt: number;
  }): Promise<boolean> {
    try {
      await this.updateItem({
        Key: LeaseEntity.key(input.name),
        ConditionExpression:
          "attribute_not_exists(PK) OR #holder = :holder OR expiresAt <= :now",
        UpdateExpression:
          "SET #type = :type, #name = :name, #holder = :holder, expiresAt = :expiresAt, updatedAt = :now, generation = if_not_exists(generation, :zero) + :one",
        ExpressionAttributeNames: { "#type": "Type", "#name": "name", "#holder": "holder" },
        ExpressionAttributeValues: {
          ":type": { S: LeaseEntity.type },
          ":name": { S: input.name },
          ":holder": { S: input.holder },
          ":now": { N: String(input.now) },
          ":expiresAt": { N: String(input.expiresAt) },
          ":zero": { N: "0" },
          ":one": { N: "1" },
        },
      });
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }
}
