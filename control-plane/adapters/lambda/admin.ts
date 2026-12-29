// IAM-only AWS Lambda adapter for operator & deploy-time admin tasks.
// Never attached to API Gateway: invoked via `aws lambda invoke` by
// scripts/deploy-dev.mjs, scripts/publish-scenarios.mjs, and scripts/grant-operator.mjs.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createControlPlane, readControlPlaneConfig } from "../../application/index.ts";
import { ValidationError } from "../../domain/errors.ts";
import type { ScenarioRuntimeContract } from "../../domain/scenarioArtifactPolicy.ts";
import { DynamoDbControlPlaneRepository } from "../dynamodb/repository.ts";

const tableName = process.env.TABLE_NAME ?? "";
const region = process.env.AWS_REGION ?? "us-east-2";
const dynamo = new DynamoDBClient({
  region,
  ...(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {}),
});
const repo = new DynamoDbControlPlaneRepository({ client: dynamo, tableName });

type AdminCommand =
  | { action: "seedCatalog" }
  | {
      action: "approveArtifact";
      args: {
        artifactKey: string;
        artifactSha256: string;
        artifactSizeBytes: number;
        environment: "dev";
        manifestKey: string;
        manifestSha256: string;
        slug: string;
        sourceManifestSha256: string;
        runtime: ScenarioRuntimeContract;
        schemaVersion: number;
      };
    }
  | {
      action: "grantOperator";
      args: { email?: string; subject?: string; revoke?: boolean };
    };

export async function handler(command: AdminCommand) {
  const config = readControlPlaneConfig(process.env);
  const app = createControlPlane({ repo, config });

  switch (command?.action) {
    case "seedCatalog": {
      const ids = await app.labs.seedCatalogInternal();
      return { ok: true, count: ids.length, ids };
    }
    case "approveArtifact": {
      const approvalId = await app.scenarioArtifacts.approve(command.args);
      return { ok: true, approvalId };
    }
    case "grantOperator": {
      const result = await app.users.grantOperator(command.args);
      return { ok: true, ...result };
    }
    default:
      throw new ValidationError(`Unknown admin action: ${String((command as { action?: unknown })?.action)}`);
  }
}
