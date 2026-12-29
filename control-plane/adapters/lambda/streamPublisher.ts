// AWS Lambda adapter for DynamoDB Streams -> AWS AppSync Events (CDC outbox).

import { processStreamBatch, type DynamoStreamRecord } from "../events/streamPublisher.ts";

const httpDomain = process.env.APPSYNC_EVENTS_HTTP_DOMAIN ?? "";
const region = process.env.AWS_REGION ?? "us-east-2";

export async function handler(event: { Records?: DynamoStreamRecord[] }) {
  return await processStreamBatch(event.Records ?? [], { httpDomain, region });
}
