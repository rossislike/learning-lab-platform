# Branch-Linked AWS Serverless Sandboxes

Each git branch can deploy an isolated, disposable AWS serverless control-plane
sandbox (`infra/aws/environments/sandbox`) via manual GitHub Actions workflows
(`.github/workflows/sandbox-deploy.yml` and `.github/workflows/sandbox-destroy.yml`)
or from a laptop, and run a real AWS integration test suite against it.

## What a sandbox provisions

A sandbox instantiates only `infra/aws/modules/control-plane` — **no EKS
cluster, VPC, NAT gateway, ALB, Route 53 zone, or CloudFront distribution**:

- **API Gateway HTTP API v2** (`/health`, `/api/v1/*`, `/api/*`, `/api/iam/*`)
- **4 AWS Lambdas** (`api`, `sweep`, `streamPublisher`, IAM-only `admin`)
- **Single-table DynamoDB** (`PAY_PER_REQUEST`, Streams `NEW_AND_OLD_IMAGES`, TTL)
- **Amazon Cognito User Pool** (`ESSENTIALS` tier, Managed Login v2, SPA client
  with IAM-gated `ALLOW_ADMIN_USER_PASSWORD_AUTH` enabled for integration tests)
- **AWS AppSync Events** (DynamoDB Streams CDC outbox → WebSocket invalidations)
- **EventBridge Scheduler** (5-minute session sweep) + SQS DLQs
- **Secrets Manager** container for `RUNNER_SHARED_SECRET`

Because everything is serverless and pay-per-request, an idle sandbox costs
~$0/month and deploys in roughly 1–2 minutes.

## Branch naming & isolation

`scripts/sandbox-name.mjs` derives a deterministic stack prefix and Terraform
state key from the git branch name:

- **Prefix:** `llp-sbx-<label>-<6-char-sha256>` (max 28 chars so the longest IAM
  role name stays within AWS's 64-character limit).
- **Cognito safety:** reserved Cognito domain substrings (`aws`, `amazon`,
  `cognito`) are stripped from `<label>` automatically (for example,
  `aws-serverless-migration` becomes `llp-sbx-serverless-mi-<hash>`).
- **Isolated Terraform state:**
  `learning-lab-platform/sandboxes/<slug>/terraform.tfstate` (with native S3
  locking).
- **AWS tags:** every resource is tagged with `Environment=sandbox`,
  `Sandbox=<sandbox_name>`, and `Branch=<branch_name>`.

Inspect what your current branch maps to:

```bash
npm run sandbox:name -- --json
```

## One-time setup

1. **Ensure the Terraform state backend exists.**
   If `infra/aws/bootstrap/terraform-backend` was torn down, bootstrap it first
   (`infra/aws/bootstrap/terraform-backend/README.md`) and update
   `config/aws-terraform-backends.json` (or pass `SANDBOX_TFSTATE_BUCKET` and
   `SANDBOX_TFSTATE_KMS_KEY_ARN` as GitHub variables).

2. **Apply the sandbox CI OIDC role (`infra/aws/bootstrap/sandbox-ci`).**
   ```bash
   cp infra/aws/bootstrap/sandbox-ci/terraform.tfvars.example infra/aws/bootstrap/sandbox-ci/terraform.tfvars
   # Fill in terraform_state_bucket, terraform_state_kms_key_arn, and optional github_sub_claim_prefix
   terraform -chdir=infra/aws/bootstrap/sandbox-ci init
   terraform -chdir=infra/aws/bootstrap/sandbox-ci apply
   terraform -chdir=infra/aws/bootstrap/sandbox-ci output -raw sandbox_ci_role_arn
   terraform -chdir=infra/aws/bootstrap/sandbox-ci output -raw sandbox_role_permissions_boundary_arn
   ```
   The role trusts only the repository's `sandbox` GitHub environment, enforces
   the `sandbox_role_permissions_boundary_arn` permissions boundary on every
   `llp-sbx-*` IAM role it creates (preventing IAM privilege escalation), and
   scopes state objects (`learning-lab-platform/sandboxes/*`), DynamoDB, Lambda
   functions, IAM roles, SQS, Secrets Manager, EventBridge Scheduler, and Log
   Groups to `llp-sbx-*`.

   > **Security note (shared AWS account):** AWS IAM does not support
   > name-prefix resource scoping for API Gateway v2, Cognito User Pools,
   > AppSync Events APIs, Lambda Event Source Mappings, CloudWatch Log Delivery,
   > or `s3:ListBucket` on the shared state bucket. Because those AWS APIs
   > cannot be prefix-scoped in IAM, treat the `sandbox` GitHub environment as
   > trusted maintainer-only and enable **Required reviewers** on it.

3. **Configure GitHub Actions.**
   - Create a GitHub Actions **Environment** named `sandbox`
     (*Settings → Environments → New environment*) and add **Required
     reviewers** (recommended whenever sandboxes share an AWS account with
     `dev`).
   - Add the **variables** (at repository level or on the `sandbox`
     environment):
     - `AWS_SANDBOX_ROLE_ARN` = `sandbox_ci_role_arn` output above
     - `AWS_SANDBOX_ROLE_BOUNDARY_ARN` = `sandbox_role_permissions_boundary_arn`
       output above
   - Optional variables (fall back to `config/aws-terraform-backends.json` if
     unset): `AWS_ACCOUNT_ID`, `AWS_REGION`, `SANDBOX_TFSTATE_BUCKET`,
     `SANDBOX_TFSTATE_KMS_KEY_ARN`.
   - Optional secret: `SANDBOX_RUNNER_SHARED_SECRET`. If omitted, `deploy`
     generates a random secret on first deploy and keeps it in Secrets Manager.

## Running in GitHub Actions

Two separate manual (`workflow_dispatch`) workflows appear in the **Actions** tab:
- **`Sandbox Deploy`** (`.github/workflows/sandbox-deploy.yml`) — deploy, test, or inspect a branch sandbox.
- **`Sandbox Destroy`** (`.github/workflows/sandbox-destroy.yml`) — tear down a branch sandbox (requires typing **`DESTROY`** to confirm).

> **First-time GitHub registration:** GitHub Actions only registers
> `workflow_dispatch` workflows once the workflow files exist on the default
> branch (`main`). Once `sandbox-deploy.yml` and `sandbox-destroy.yml` are on
> `main`, you can run them against any branch that also contains the workflow
> files via the UI branch selector or `gh workflow run --ref <branch>` (merge
> or rebase `main` into older branches first). To tear down a sandbox whose
> branch is older or has already been deleted, dispatch against `main` with an
> explicit `sandbox_name`:
>
> ```bash
> gh workflow run sandbox-destroy.yml --ref main -f sandbox_name=<slug> -f confirm=DESTROY
> ```

Trigger them from the GitHub Actions UI or with `gh`:

```bash
# Deploy (or update) this branch's sandbox and run the full integration suite
gh workflow run sandbox-deploy.yml --ref "$(git branch --show-current)" -f mode=deploy-and-test

# Deploy only (without running integration tests)
gh workflow run sandbox-deploy.yml --ref "$(git branch --show-current)" -f mode=deploy

# Re-run only the integration tests against the already-deployed sandbox
gh workflow run sandbox-deploy.yml --ref "$(git branch --show-current)" -f mode=test

# Check health, Lambda states, and SQS DLQs
gh workflow run sandbox-deploy.yml --ref "$(git branch --show-current)" -f mode=status

# Tear down the branch's sandbox when finished (explicit DESTROY confirmation required)
gh workflow run sandbox-destroy.yml --ref "$(git branch --show-current)" -f confirm=DESTROY
```

Pass `-f sandbox_name=<slug>` to target an explicit sandbox name instead of
deriving it from the branch (useful with `--ref main` when tearing down a
sandbox for an older or already-deleted branch). Sandboxes stay running after
`Sandbox Deploy` until you run `Sandbox Destroy`. Both workflows share the same
per-sandbox concurrency group (`cancel-in-progress: false`) so deploy and
destroy never race; per GitHub Actions concurrency semantics, each sandbox
allows at most one running job and one pending job (queuing another run while
one is already pending supersedes the earlier pending run).

## Running locally (end-to-end with `kind` + TLS proxy + Vite)

To run the full interactive experience (real AWS Cognito sign-in, API Gateway,
Lambda, DynamoDB, AppSync Events **plus** real terminal/OpenVSCode/React
preview session pods on your local `kind` cluster — ~$0/month with no EKS):

### One-time local HTTPS setup (`mkcert`)

`sandbox:dev` serves the app at **`https://app.lab.localhost:8443`** and session
endpoints at **`https://ws-<route>.lab.localhost:8443`** and
**`https://pv-<route>.lab.localhost:8443`**. All three share the registrable
domain `lab.localhost` (same-site for `SameSite=Lax` cookies, cross-origin for
ADR 0004 preview isolation), use HTTPS for Cognito callbacks, and exercise the
production `__Host-llp` `Secure; HttpOnly; SameSite=Lax; Path=/` cookie flow.

Install and trust a local CA once with `mkcert`:

```bash
brew install mkcert && mkcert -install
```

*(Chrome and Firefox automatically resolve `*.lab.localhost` to `127.0.0.1` per
RFC 6761. Safari does not resolve arbitrary `*.localhost` subdomains on macOS;
use Chrome or Firefox, or add explicit `127.0.0.1 app.lab.localhost` entries in
`/etc/hosts` if testing only the app shell in Safari.)*

### Start `sandbox:dev`

```bash
npm run sandbox:dev
```

One command handles everything:
1. Ensures a locally trusted `mkcert` wildcard certificate for
   `app.lab.localhost` and `*.lab.localhost` exists under `build/sandbox/tls/`.
2. Deploys (or updates) your current branch's AWS serverless sandbox if needed
   (including allowing `https://app.lab.localhost:8443` in Cognito and API
   Gateway CORS).
3. Re-seeds the scenario catalog and approves all active scenarios via the
   sandbox's IAM-only `admin` Lambda so every lab can start sessions.
4. Configures and starts your local `kind` cluster (`llp-dispatcher` +
   `llp-gateway`, mounting `scenarios/` via `hostPath`) pointed at the AWS
   sandbox API with `gateway.hostSuffix=lab.localhost`,
   `gateway.appOrigin=https://app.lab.localhost:8443`,
   `gateway.publicScheme=https`, `gateway.publicPort=8443`,
   `gateway.secureCookies=true`, and `gateway.devPage=false`.
5. Starts a local HTTPS/WSS TLS proxy (`127.0.0.1:8443` → `127.0.0.1:8080`) and
   the local Vite dev server (`127.0.0.1:5174` with `--strictPort`) wired to the
   sandbox's Cognito, API, and AppSync Events outputs.

Then open **`https://app.lab.localhost:8443`**, sign in with Cognito, and launch
any scenario.

> **Note:** Running `npm run cluster:deploy` (or `npm run dev:all`) directly
> resets the local `kind` gateway/dispatcher back to `.env.local` and plain-HTTP
> `http://app.lab.localhost:8080`. Re-run `npm run sandbox:dev -- --skip-build`
> whenever you want to point `kind` back at your AWS sandbox.

Useful flags & individual commands:

```bash
npm run sandbox:dev -- --skip-build   # faster restart reusing existing local Docker images
npm run sandbox:dev -- --deploy       # force Terraform + Lambda redeploy first
npm run sandbox:dev -- --skip-cluster # Vite only on http://localhost:5174 (no mkcert or kind)
npm run sandbox:approve               # seed catalog + approve all active scenarios and exit
npm run sandbox:deploy                # terraform apply + bundle & upload Lambdas + seed catalog
npm run sandbox:test                  # run AWS integration suite against this branch's sandbox
npm run sandbox:test -- --allow-preapproved # allow running sandbox:test after sandbox:dev approved all scenarios
npm run sandbox:status                # /health, Lambda config, SQS DLQs
npm run sandbox:destroy               # terraform destroy for this branch's sandbox
```

Pass `-- --branch <name>` or `-- --sandbox <name>` to target another sandbox.
To grant yourself operator access (`/admin`) after signing in once:

```bash
OUTPUTS="build/sandbox/$(node scripts/sandbox-name.mjs --json | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).slug)')/outputs.json"
npm run operator:grant -- \
  --function "$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).admin_lambda_name" "$OUTPUTS")" \
  --region "$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).aws_region" "$OUTPUTS")" \
  --email you@example.com
```

*(Note: stop the local `kind` dispatcher with `npm run cluster:down` before
running `npm run sandbox:test` against the same sandbox, so the live dispatcher
does not race with the integration test's simulated dispatcher calls. If you
already ran `npm run sandbox:dev` on that sandbox, pass `-- --allow-preapproved`
to `npm run sandbox:test`.)*

## What the integration test suite verifies (`scripts/sandbox-integration-test.mjs`)

1. **API Gateway health, CORS allowlist & 404** (`GET /health`, allowed vs.
   disallowed `Origin` preflight, unknown route).
2. **Real Cognito authentication** (creates two ephemeral `.invalid` users via
   `AdminCreateUser` + `AdminInitiateAuth`, always deleted in `finally`).
3. **Security boundaries** (unauthenticated `401`, forged JWT `401`, Cognito ID
   token rejected on `/api/v1/*` by scope check, browser RPCs closed on `/api/*`,
   wrong `runnerSecret` rejected, unsigned `/api/iam/*` rejected with `403`).
4. **Profile sync & instant operator grant/revoke** via the IAM-only `admin`
   Lambda (`sessions:listAll` flips from `403` → `200` → `403` immediately).
5. **Catalog & hosted scenario artifact approval** (`areas:list`, `labs:list`,
   unapproved scenario blocked on `sessions:request`, `approveArtifact`
   idempotent).
6. **AppSync Events WebSocket authorization** (allows own owner channel and
   `/default/public/runners`; refuses another learner's channel and
   `/default/operators/sessions`).
7. **Full session + runner ACL + workspace access + step recording + CDC
   delivery** (Secrets Manager runner secret, heartbeat, lease mutual exclusion,
   session request, atomic owner lock `409`, cross-learner isolation `404`
   `NOT_FOUND`, `markStarting` → `issueAgentToken` → `updateRunnerMetadata` →
   `markRunning`, browser DTO hides `podIp`/`agentTokenHash`, one-time bootstrap
   consumption and replay rejection, `checkGrant` & `resolveRoute`,
   `steps:recordStepResult` with `sessionToken`, `stop` immediately invalidates
   grants via revocation and session-status enforcement, `markCleaned` releases
   lock, and DynamoDB Streams → `streamPublisher` → AppSync Events delivers
   sanitized invalidations over WebSocket).
8. **EventBridge `sweep` Lambda** invocation (`failed === 0`).
9. **SQS DLQ health** (zero visible or in-flight messages in both
   `stream-publisher-dlq` and `sweep-dlq`).
