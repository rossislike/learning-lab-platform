# ADR 0008: AWS Serverless Control Plane and Cognito Authentication

- **Status:** Accepted (experimental migration branch `aws-serverless-migration`)
- **Date:** 2026-12-29
- **Supersedes (control plane & auth):** Convex Cloud control plane and Clerk authentication

## Context

The platform previously ran its control plane on Convex Cloud and user authentication on Clerk, while running learner workspaces, the dispatcher, and the workspace gateway on Kubernetes (`kind` locally, EKS Auto Mode in AWS `dev` per ADR 0005 and ADR 0007).

We want to test consolidating the control plane and authentication onto AWS-native serverless services so that:
1. All hosted infrastructure lives in our AWS account under Terraform.
2. The control plane does not depend on the EKS workspace cluster, so that the web app, auth, catalog, and progress history could stay online for ~$4–10/mo while EKS (~$155/mo baseline) is torn down. This needs the Terraform root split described under Trade-offs.
3. The Kubernetes workspace execution model (ADR 0005), gateway routing (ADR 0003), and host-bound workspace access grants (ADR 0004) remain intact.

## Decision

### 1. Authentication: Amazon Cognito User Pools (Essentials)
- Replace Clerk (`@clerk/react`, Clerk JWT template) with **Amazon Cognito User Pools** on the Essentials tier using **Managed Login** and OAuth 2.0 **Authorization Code + PKCE** (public SPA app client, no client secret).
- Browser tokens stay in memory (never `localStorage` or parent-domain cookies, preserving ADR 0004 isolation from same-site `pv-*` learner preview origins).
- Access token lifetime is kept short (5 minutes). Sign-out revokes the refresh token and the gateway cookies (`workspaceEndpoints.setOwner(null)`), tells the app's other tabs through a `BroadcastChannel` (a signal, never a token), and goes through Cognito's `/logout`. Neither revocation holds up the sign-out for more than 3 seconds; cookies whose revocation was not confirmed are revoked on the next page load.
- **Reload behavior:** because tokens are only in memory, a reload or a new tab starts signed out and needs a click on *Sign in*; while Cognito's own session cookie is valid that is a redirect without a password. Being signed out after a reload is not a sign-out: the gateway cookies stay, so workspaces open in other tabs keep working.
- An email counts only when the ID token says `email_verified`, and a changed address must be verified before Cognito applies it: operators are granted by email.
- Operator authorization remains in the application database (`User.role = "operator"`) rather than Cognito groups so role revocations take effect immediately on the next API call.
- `ALLOW_UNAUTHENTICATED_LOCAL_MODE=true` remains available exclusively for local development and is refused whenever `HOSTED_ENVIRONMENT=dev`.

### 2. Control Plane: API Gateway HTTP API + AWS Lambda + DynamoDB + AppSync Events + EventBridge Scheduler
- **Single-table Amazon DynamoDB** (`PAY_PER_REQUEST`, 3 overloaded GSIs, Streams `NEW_AND_OLD_IMAGES`, TTL) designed access-pattern-first — see [`docs/dynamodb-data-model.md`](../dynamodb-data-model.md).
- **Hexagonal architecture (`control-plane/`)**:
  - `domain/`: pure policies, lifecycle rules, IDs, errors, and browser-safe DTOs with zero AWS/HTTP dependencies.
  - `ports/`: purpose-named `ControlPlaneRepository` interface (one method per access pattern).
  - `application/`: use-case services tested offline against an in-memory transactional repository adapter.
  - `adapters/dynamodb/`: single-table entity modules and data-access functions (`@aws-sdk/client-dynamodb`).
  - `adapters/http/` & `adapters/lambda/`: thin API Gateway HTTP API v2, EventBridge sweep, DynamoDB Streams publisher, and IAM-only admin Lambda handlers.
  - `local/`: local HTTP + SSE control-plane server wrapping the same application core so `npm run dev:all` runs with `kind` without external cloud accounts.
- **Transactional Outbox via CDC (DynamoDB Streams → Lambda → AppSync Events)**:
  - Avoids dual-write inconsistency between DynamoDB mutations and real-time UI updates.
  - The `streamPublisher` Lambda filters on `eventName` and `Type`, publishes lightweight invalidation messages (never internal fields like `podIp` or token hashes) to scoped AppSync Events channels with exponential backoff + jitter, stops at the first record that fails and reports its sequence number, and routes poison records to an SQS DLQ.
  - The AppSync Events channel namespace JS handler authorizes `onSubscribe` against Cognito identity (`sub` for owner channels, operator claim/group for operator channel) and restricts `onPublish` to IAM.
- **Anti-Corruption Layer (ACL) for runners**:
  - The HTTP API exposes `/api/query` and `/api/mutation` accepting the existing `{ path, args, format }` RPC envelope so `runner/dispatcher`, `runner/gateway`, `runner/session-agent`, and `scripts/gateway-smoke.mjs` migrate with minimal protocol churn.
  - Each surface serves only its callers. `/api/*` (public route, shared secret or session token): runner calls and `steps:recordStepResult`. `/api/v1/*` (Cognito access token, `openid` scope): browser calls. `/api/iam/*` (SigV4): runner calls from the roles in `allowed_runner_iam_arns`, which is empty, so closed, until runners move to it. Unauthenticated local mode also serves browser calls on `/api/*`.
  - **Decommission plan (technical debt):** Once all callers are validated on AWS, migrate runners to dedicated versioned REST routes (`/api/v1/runner/...` with EKS Pod Identity IAM SigV4) and remove the `/api/query` & `/api/mutation` compatibility endpoints.
- **Secrets management**:
  - Terraform creates only the `aws_secretsmanager_secret` container (never storing secret values in Terraform state). `deploy-dev.mjs` writes `RUNNER_SHARED_SECRET` to Secrets Manager, and the API Lambda reads and caches it at runtime via `RUNNER_SECRET_ARN` (only for shared-secret calls; the cached value outlives a Secrets Manager outage). The secret can carry a previous value during a rotation.

### 3. Scheduled Expiry & Admin Operations
- Replace Convex Crons with an **EventBridge Scheduler** 5-minute schedule invoking the `sweep` Lambda (with SQS DLQ).
- Replace Convex CLI internal mutations (`labs:seedCatalogInternal`, `scenarioArtifacts:approve`, `users:grantOperator`) with an **IAM-only `admin` Lambda** (no public HTTP route), invoked via `aws lambda invoke` from `deploy-dev.mjs`, `publish-scenarios.mjs`, and `scripts/grant-operator.mjs`.

## Consequences

### Positive
- Eliminates Convex Cloud and Clerk dependencies; entire hosted stack is managed by Terraform in AWS.
- The control plane costs ~$0–10/mo and has no runtime dependency on EKS.
- Learner pods (`sessions-egress-internet-only`) reach API Gateway over public HTTPS with no cluster-ingress workarounds.
- Fixes the ADR 0003 leak where browser session queries previously returned `podIp` and `agentTokenHash`.
- Full offline unit/handler testing via hexagonal ports + local dev server for `kind`.

### Trade-offs & Mitigations
- **One Terraform root for `dev`.** The control plane and the EKS platform share `infra/aws/environments/dev`: one apply, one state, outputs wired directly. The price is that `npm run infra:dev:destroy` also destroys the Cognito user pool, the DynamoDB table and so every account and all progress. That is acceptable while `dev` is disposable. To keep the control plane online without EKS, split the root first (a `dev-control-plane` root with the control plane, frontend and DNS; a `dev-platform` root with the VPC, EKS and ECR that reads its outputs), and turn on `enable_deletion_protection` and `enable_point_in_time_recovery` there.
- DynamoDB requires explicit `ActiveOwnerLock` and `ActiveSessionQuota` items in `TransactWriteItems` and read-time `expiresAt` checks alongside TTL.
- Local dev cannot faithfully emulate API Gateway JWT authorizers, AppSync Events, or EventBridge Scheduler; local dev uses the local control-plane server + SSE/polling, while hosted AWS validation tests Cognito, AppSync Events, and IAM policies in `dev`.
- Cognito rejects plain HTTP on non-`localhost` hostnames (`http://app.lab.localhost:8080`); local Cognito testing must use `http://localhost:<port>` or HTTPS.
