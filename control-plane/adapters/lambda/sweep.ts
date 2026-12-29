// AWS Lambda adapter for EventBridge Scheduler (runs every 5 minutes).
// Replaces Convex crons.ts -> sessions.sweep.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createControlPlane, readControlPlaneConfig } from "../../application/index.ts";
import { DynamoDbControlPlaneRepository } from "../dynamodb/repository.ts";

const tableName = process.env.TABLE_NAME ?? "";
const region = process.env.AWS_REGION ?? "us-east-2";
const dynamo = new DynamoDBClient({
  region,
  ...(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {}),
});
const repo = new DynamoDbControlPlaneRepository({ client: dynamo, tableName });

export async function handler(
  event: { graceMs?: number; startupTimeoutMs?: number; staleHeartbeatMs?: number } = {},
) {
  const config = readControlPlaneConfig(process.env);
  const app = createControlPlane({ repo, config });
  const result = await app.sessions.sweep(event);
  console.log("[sweep]", JSON.stringify(result));
  return result;
}
