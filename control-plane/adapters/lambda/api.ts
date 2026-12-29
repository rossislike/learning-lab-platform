// AWS Lambda adapter for API Gateway HTTP API v2.
// Composition root: wires DynamoDB repository, Cognito JWT verifier,
// Secrets Manager runner secrets loader, runner IAM allowlist, and the hexagonal ControlPlane core.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createControlPlane, readControlPlaneConfig } from "../../application/index.ts";
import { DynamoDbControlPlaneRepository } from "../dynamodb/repository.ts";
import { createCognitoJwtVerifier } from "../http/cognitoJwt.ts";
import { createHttpRouter } from "../http/router.ts";
import { isAllowedRunnerPrincipal, parseRunnerIamAllowlist } from "../http/runnerIam.ts";
import { createRunnerSecretsLoader } from "../http/secrets.ts";

type ApiGatewayV2Event = {
  rawPath?: string;
  body?: string;
  isBase64Encoded?: boolean;
  headers?: Record<string, string | undefined>;
  requestContext?: {
    http?: { method?: string; path?: string };
    authorizer?: { iam?: { userArn?: string } };
    requestId?: string;
  };
};

const tableName = process.env.TABLE_NAME ?? "";
const region = process.env.AWS_REGION ?? "us-east-2";
const dynamo = new DynamoDBClient({
  region,
  ...(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {}),
});
const repo = new DynamoDbControlPlaneRepository({ client: dynamo, tableName });

const jwtVerifier =
  process.env.COGNITO_USER_POOL_ID && process.env.COGNITO_CLIENT_ID
    ? createCognitoJwtVerifier({
        userPoolId: process.env.COGNITO_USER_POOL_ID,
        clientId: process.env.COGNITO_CLIENT_ID,
      })
    : undefined;

const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);

const runnerPrincipals = parseRunnerIamAllowlist(process.env.ALLOWED_RUNNER_IAM_ARNS);

const config = readControlPlaneConfig(process.env);
const router = createHttpRouter({
  app: createControlPlane({ repo, config }),
  jwtVerifier,
  corsOrigin: (origin) => (origin && allowedOrigins.has(origin) ? origin : undefined),
  loadRunnerSecrets: createRunnerSecretsLoader({ region }),
  allowUnauthenticatedLocalMode: config.allowUnauthenticatedLocalMode,
});

export async function handler(event: ApiGatewayV2Event) {
  const { http, authorizer, requestId } = event.requestContext ?? {};
  const body =
    event.body && event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;

  return await router({
    method: http?.method ?? "GET",
    path: event.rawPath ?? http?.path ?? "/",
    headers: event.headers ?? {},
    body,
    runnerIamAuthorized: isAllowedRunnerPrincipal(authorizer?.iam?.userArn, runnerPrincipals),
    requestId,
  });
}
