// Transactional Outbox via CDC (DynamoDB Streams -> AWS AppSync Events).
// Never publishes internal fields (podIp, agentTokenHash, verifierHash).
// Retries transient 429/5xx with exponential backoff + jitter and returns
// partial batch item failures so unrecoverable records route to the SQS DLQ.

import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";

export type DynamoStreamRecord = {
  eventID?: string;
  eventName?: "INSERT" | "MODIFY" | "REMOVE";
  dynamodb?: {
    SequenceNumber?: string;
    NewImage?: Record<string, { S?: string; N?: string; BOOL?: boolean }>;
    OldImage?: Record<string, { S?: string; N?: string; BOOL?: boolean }>;
  };
};

export type AppSyncPublishEvent = {
  channel: string;
  events: string[];
};

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 150;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Extracts safe invalidation channels + lightweight payloads from one stream record. */
export function extractInvalidations(record: DynamoStreamRecord): AppSyncPublishEvent[] {
  const image = record.dynamodb?.NewImage ?? record.dynamodb?.OldImage;
  if (!image) return [];
  const type = image.Type?.S;
  const timestamp = Number(image.updatedAt?.N ?? image.lastSeenAt?.N ?? Date.now());

  if (type === "Session") {
    const sessionId = image.sessionId?.S;
    const status = image.status?.S;
    const ownerSubject = image.ownerSubject?.S;
    if (!sessionId) return [];
    const payload = JSON.stringify({ kind: "sessions", sessionId, status, timestamp });
    const out: AppSyncPublishEvent[] = [
      { channel: "/default/operators/sessions", events: [payload] },
    ];
    if (ownerSubject) {
      out.push({ channel: `/default/owner/${ownerSubject}/sessions`, events: [payload] });
    }
    return out;
  }

  if (type === "SessionStep") {
    const sessionId = image.sessionId?.S;
    const ownerSubject = image.ownerSubject?.S;
    // Without a signed-in owner nobody may subscribe to the step.
    if (!sessionId || !ownerSubject) return [];
    const payload = JSON.stringify({
      kind: "steps",
      sessionId,
      stepIndex: Number(image.stepIndex?.N ?? 0),
      status: image.status?.S,
      timestamp,
    });
    return [{ channel: `/default/owner/${ownerSubject}/steps`, events: [payload] }];
  }

  if (type === "RunnerHeartbeat") {
    const runnerId = image.runnerId?.S;
    const payload = JSON.stringify({ kind: "runners", runnerId, timestamp });
    return [{ channel: "/default/public/runners", events: [payload] }];
  }

  if (type === "Lab" || type === "Area") {
    const payload = JSON.stringify({ kind: "catalog", type, timestamp });
    return [{ channel: "/default/public/catalog", events: [payload] }];
  }

  return [];
}

export async function publishToAppSyncEvents({
  httpDomain,
  region,
  channel,
  events,
  fetchImpl = globalThis.fetch,
  signRequest,
}: {
  httpDomain: string;
  region: string;
  channel: string;
  events: string[];
  fetchImpl?: typeof globalThis.fetch;
  signRequest?: (req: {
    hostname: string;
    path: string;
    method: string;
    headers: Record<string, string>;
    body: string;
  }) => Promise<{ headers: Record<string, string> }>;
}): Promise<void> {
  const hostname = httpDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const path = "/event";
  const body = JSON.stringify({ channel, events });

  const signer =
    signRequest ??
    (async (req) => {
      const sigv4 = new SignatureV4({
        credentials: defaultProvider(),
        region,
        service: "appsync",
        sha256: Sha256,
      });
      const signed = await sigv4.sign({
        method: req.method,
        protocol: "https:",
        hostname: req.hostname,
        path: req.path,
        headers: req.headers,
        body: req.body,
      });
      return { headers: signed.headers as Record<string, string> };
    });

  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const signed = await signer({
        hostname,
        path,
        method: "POST",
        headers: {
          host: hostname,
          "content-type": "application/json",
        },
        body,
      });
      const resp = await fetchImpl(`https://${hostname}${path}`, {
        method: "POST",
        headers: signed.headers,
        body,
      });
      if (resp.ok) return;
      const text = await resp.text().catch(() => "");
      lastError = new Error(`AppSync Events publish failed (${resp.status}): ${text.slice(0, 200)}`);
      // Retry only transient 429 / 5xx errors
      if (resp.status !== 429 && resp.status < 500) break;
    } catch (error) {
      lastError = error;
    }
    if (attempt < MAX_ATTEMPTS) {
      const jitter = Math.floor(Math.random() * 100);
      await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1) + jitter);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Publishes a shard batch in order and stops at the first record that fails:
 * Lambda resumes from the reported sequence number, so anything published
 * after it would be published twice.
 */
export async function processStreamBatch(
  records: DynamoStreamRecord[],
  {
    httpDomain,
    region,
    publish = publishToAppSyncEvents,
  }: {
    httpDomain: string;
    region: string;
    publish?: typeof publishToAppSyncEvents;
  },
): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> {
  if (!httpDomain) return { batchItemFailures: [] };

  for (const record of records) {
    const invalidations = extractInvalidations(record);
    if (invalidations.length === 0) continue;
    try {
      for (const item of invalidations) {
        await publish({
          httpDomain,
          region,
          channel: item.channel,
          events: item.events,
        });
      }
    } catch (error) {
      const sequenceNumber = record.dynamodb?.SequenceNumber;
      console.error("[stream-publisher] publish failed", { eventID: record.eventID, sequenceNumber, error });
      // Nothing to resume from: fail the whole batch rather than drop the record.
      if (!sequenceNumber) throw error;
      return { batchItemFailures: [{ itemIdentifier: sequenceNumber }] };
    }
  }
  return { batchItemFailures: [] };
}
