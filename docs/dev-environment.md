# The `dev` environment (EKS)

> **Not deployed right now.** `dev` was destroyed on 2026-10-30, and the
> account-security and state-backend roots followed on 2026-11-23
> ([Full teardown](../infra/aws/README.md#full-teardown) lists what is left).
> Everything below describes the environment as it runs once the roots are
> applied again
> ([Bringing it back](../infra/aws/README.md#bringing-it-back)).

`dev` is the one hosted environment (ADR 0007): EKS Auto Mode in account
`442359104502`, region `us-east-2`, the frontend on S3 + CloudFront, and the
serverless control plane with Cognito sign-in
([ADR 0008](decisions/0008-aws-serverless-control-plane-and-cognito.md)).

| | value |
|---|---|
| App | `https://app.dev.learning-lab-platform.rumothy.com` (CloudFront) |
| Session endpoints | `ws-<route>.dev.learning-lab-platform.rumothy.com`, `pv-<route>.…` (ALB → gateway) |
| Control plane | API Gateway `learning-lab-dev-control-plane` → Lambda → DynamoDB (`terraform output api_url`) |
| Sign-in | Cognito Managed Login (`terraform output cognito_domain`), required |
| Cluster | `learning-lab-dev` (Auto Mode: `general-purpose` + `system` node pools) |
| Scenario bundles | `s3://learning-lab-dev-bundles-<account>-us-east-2/scenarios/<slug>/bundles/sha256/<digest>.tar`, approved in the control plane |
| Terraform | `infra/aws/environments/dev` → `modules/eks-platform`, `modules/control-plane`, `modules/github-deploy`; state key `learning-lab-platform/dev/terraform.tfstate` |

The app and the session hosts share the site `rumothy.com`, so the gateway's
`SameSite=Lax` `__Host-llp` cookie is sent from the app to the endpoint hosts
(ADR 0004). The ALB terminates TLS with the wildcard certificate and keeps
idle connections for an hour (WebSocket terminals).

## One-time setup

1. **Terraform.** Copy `dev.s3.tfbackend.example` → `dev.s3.tfbackend` and
   `dev.tfvars.example` → `dev.tfvars` in `infra/aws/environments/dev`
   (both ignored). Set `parent_domain` and decide the DNS zone **before the
   first apply** (the tfvars example spells out both options):

   - **Existing zone:** a public Route 53 zone in this account holds
     `parent_domain` (the zone named `parent_domain` is looked up; set
     `dns_zone_name` when it is a parent, e.g. `rumothy.com`). Then:

     ```bash
     npm run infra:dev:init
     npm run infra:dev:plan
     npm run infra:dev:apply      # ~15 min: VPC, EKS, ECR, ACM, Route 53, S3, CloudFront, control plane
     ```

   - **New zone** (`create_dns_zone = true`): a full apply would wait on
     certificate validation until the zone is delegated, and the
     `name_servers` output only appears once an apply finishes. Apply the
     zone alone first, delegate it, then apply everything:

     ```bash
     npm run infra:dev:init
     terraform -chdir=infra/aws/environments/dev apply -var-file=dev.tfvars \
       -target=module.platform.aws_route53_zone.environment
     terraform -chdir=infra/aws/environments/dev output name_servers
     # if the output is empty: aws route53 list-hosted-zones-by-name --dns-name dev.<parent_domain>
     #   then aws route53 get-hosted-zone --id <zone id> --query DelegationSet.NameServers
     # add those as NS records for dev.<parent_domain> at the parent; wait until
     #   dig +short NS dev.<parent_domain> returns them
     npm run infra:dev:apply
     ```

   The principal that applies becomes cluster admin
   (`bootstrap_cluster_creator_admin_permissions`); add others with
   `cluster_admin_principal_arns` (never the applying principal itself: a
   second access entry for it fails). The Kubernetes version defaults to
   `1.34` with `upgrade_policy` standard support only; check
   `aws eks describe-cluster-versions` before raising it.

   Commit `infra/aws/environments/dev/.terraform.lock.hcl` after the first
   `infra:dev:init` so every machine uses the same provider build (as
   `account-security` does). Record the checksums for both the laptop and
   the CI runners first, or CI's `init -lockfile=readonly` has only the
   registry hashes to go on:

   ```bash
   terraform -chdir=infra/aws/environments/dev providers lock \
     -platform=linux_amd64 -platform=darwin_arm64
   ```

2. **Control plane.** Terraform creates it with a placeholder Lambda package
   that answers 503; `deploy:dev control-plane` uploads the code and writes the
   runner secret to Secrets Manager. `max_active_sessions` in the dev root and
   `sessions.maxPods` in `values-dev.yaml` are the same limit (20): change both.
   `HOSTED_ENVIRONMENT=dev` and `ALLOW_UNAUTHENTICATED_LOCAL_MODE=false` are set
   by Terraform.

3. **`.env.dev`** (ignored) for the deploy scripts:

   ```text
   RUNNER_SHARED_SECRET=<long random value>
   ```

   Only `control-plane` and `chart` (and so `all`) need it; everything else
   comes from Terraform outputs.

4. **Docker buildx.** The images are pushed for `linux/amd64` and
   `linux/arm64`, which needs a `docker-container` builder and, for the
   non-native platform, QEMU emulation (Docker Desktop ships it):

   ```bash
   docker buildx create --name llp --use
   docker buildx inspect --bootstrap    # lists linux/amd64 and linux/arm64
   ```

   `IMAGE_PLATFORMS=linux/amd64 npm run deploy:dev -- images` builds one
   platform (faster). dev pins every pod — gateway, dispatcher, reaper and
   session pods — to `kubernetes.io/arch: amd64` (`nodeArch` in
   `values-dev.yaml`; the dispatcher passes it to session pods as
   `SESSION_NODE_ARCH`), because CI pushes amd64-only images, so amd64 is all
   dev needs; the arm64 half of a local multi-arch push is unused there.

## Operators

`/admin` (sessions of every learner, Stop, Seed scenarios) is for operators.
The role is a field on the `User` item and is granted from the CLI, through the
IAM-only admin Lambda, after the person has signed in once:

```bash
npm run operator:grant -- --email you@example.com
npm run operator:grant -- --email you@example.com --revoke
```

If more than one account carries the email the command refuses; pass
`--subject <cognito-sub>` instead. Operators can see and stop every session and
read its events; they get no workspace or step access to another learner's
session.

Locally with auth disabled everyone is an operator. Learner queries
(`sessions.list`, `progress.completedLabs`) are owner-indexed; `sessions.listAll` and
`labs.seedScenarios` require the role.

## Deploying

```bash
npm run deploy:dev                # images → control-plane → chart → dns → scenarios → frontend
npm run deploy:dev -- images      # multi-arch build + push to ECR, digests recorded in build/dev-images.json
npm run deploy:dev -- control-plane  # runner secret → Secrets Manager, Lambda bundles, seed the catalog
npm run deploy:dev -- chart       # network-policy switch, then helm upgrade with values-dev.yaml + Terraform outputs
npm run deploy:dev -- dns         # *.dev.<domain> CNAME → the Ingress ALB (after the first chart install)
npm run deploy:dev -- scenarios   # bundles → S3 by digest → scenarioArtifacts:approve
npm run deploy:dev -- frontend    # vite build --mode production → s3 sync → CloudFront invalidation
npm run deploy:dev -- status
npm run deploy:dev -- teardown    # before infra:dev:destroy (see Operating)
```

Every step reads `terraform output -json` from the dev root, so nothing
environment-specific is written into the repository. Deploys to `dev` are
triggered manually from `main` via GitHub Actions (below); there is no
promotion pipeline. `control-plane` goes before
`chart` in `all` so the API already knows the runner secret and the calls of the
new pods. Roll back in the reverse order (`chart`, then `control-plane`).

**Rotating the runner secret:** set `RUNNER_SHARED_SECRET` to the new value and
`PREVIOUS_RUNNER_SHARED_SECRET` to the old one, and run `control-plane`. The API
accepts both, but caches the secret for 5 minutes: wait that long before
`chart`, which gives the new value to the dispatcher and the gateway. Then unset
`PREVIOUS_RUNNER_SHARED_SECRET` and run `control-plane` again.

Image tags are the commit SHA (`IMAGE_TAG` overrides it; CI sets it to the
commit); a dirty working tree gets `<sha>-dirty-<unix time>` so a tag never
names two builds (the chart always deploys by digest). `chart` deploys the
digests `images` recorded in `build/dev-images.json`; without that file (a
fresh machine or runner) it looks up the images tagged `IMAGE_TAG`, or the
clean `HEAD` commit, in ECR. ECR keeps the 10 newest tagged images per repository
and expires untagged ones after 7 days (the per-platform children of a
multi-arch image are untagged but protected while their index exists).

The chart gets `controlPlaneUrl` and `runnerSecret`, and the AWS CLI the runner
secret, from a temporary `0600` file under `build/` (deleted afterwards), never
from the command line, which every local process can read. The
dispatcher and gateway pods carry a checksum of both, so a changed secret
rolls them.

The frontend build sets `VITE_API_URL`, `VITE_AUTH_MODE=configured`,
`VITE_PRODUCT_SURFACE=dev` and the Cognito and AppSync values explicitly;
those win over `.env`/`.env.local`, but any other `VITE_` value in those
files still reaches the build, so keep local-only switches out of them or
unset them before deploying. Hashed files under `assets/` are uploaded with
a one-year immutable `Cache-Control` and never deleted (a tab still on the
previous build can load its lazy chunks); everything else, including
`index.html`, with `no-cache`. CloudFront caches `assets/*` and revalidates
everything else, and sends `frame-ancestors 'none'` (plus
`X-Frame-Options: DENY`) on every response.

### How sessions get their scenario in dev

Local kind mounts `scenarios/` into the node (`BUNDLE_MODE=hostPath`). In
dev the dispatcher runs with `BUNDLE_MODE=s3`: `sessions.request` records the
active approval (`hostedScenario`: key + sha256) on the session; the
dispatcher presigns a 15-minute GET URL for that key with its Pod Identity
credentials (`runner/shared/aws-sigv4.mjs`, no SDK) and the pod's `bundle`
init container (the session image itself: `curl` with CA certificates,
`sha256sum`, GNU `tar`; override with `bundle.initImage`) downloads it with
TLS verification (three attempts), checks the digest, and unpacks it into the
`/scenario` volume. Busybox was tried first and cannot complete a TLS
handshake with S3 ("connection reset by peer"), which failed every session
on the first deploy. Session pods never hold AWS credentials. The dispatcher's role can only `s3:GetObject` the
`scenarios/*/bundles/sha256/*` keys; credential or presign failures are
logged and retried on the next tick until the startup timeout, rather than
failing the session at once. In s3 mode the pod is shaped by the runtime
contract approved with the bundle (`hostedScenario.runtime`), not by the
live `Lab` item.

`sessions.request` itself rejects a scenario with no active approval for
`dev` ("Hosted scenario artifact is not approved for this environment"),
so learners see the error before any pod exists; the dispatcher's "no
approved scenario bundle" error only covers rows created before the
approval existed. Run `npm run deploy:dev -- scenarios` after changing
scenarios.

Session pods carry `karpenter.sh/do-not-disrupt: "true"`, so Auto Mode
does not evict them when it consolidates nodes (a node with a session pod
is only reclaimed after the pod ends; `activeDeadlineSeconds` bounds that).

### What is not Terraform

- The `*.dev.<domain>` CNAME is written by `deploy:dev dns` because the ALB
  only exists once the Ingress is created by the chart.
- Kubernetes objects (namespaces, RBAC, quotas, network policies, Ingress,
  IngressClass) are the Helm chart, as on kind.
- The `kube-system/amazon-vpc-cni` ConfigMap that switches on Auto Mode's
  network-policy controller (`enable-network-policy-controller: "true"`) is
  applied by `deploy:dev chart` with `kubectl apply --server-side`, not by
  the chart: Auto Mode may already have that ConfigMap and Helm refuses to
  adopt objects it did not create.
- The Lambda code and the value of the runner secret (`deploy:dev
  control-plane`), so neither is in the Terraform state.

## CI and manual deploys to dev

`.github/workflows/ci.yml` runs on every pull request and push to `main`: lint,
types, unit tests, the Lambda bundles, catalog check, a production frontend
build, Terraform `fmt`/`validate` for every root, the `modules/control-plane`
tests, `helm lint`/`template`, and the session-image integration test (the
image is built on the runner and the agent is driven over Docker). It never
holds AWS credentials or deploys automatically.

All `dev` deployments and teardowns are triggered manually from GitHub Actions
(*Actions → Run workflow* on `main`, gated by the `dev-infra` GitHub
environment for Terraform lifecycle workflows and the `dev` environment for
app-only deploys):

- **`Dev Deploy`** (`.github/workflows/dev-apply.yml`, environment `dev-infra`) —
  Terraform `plan` / `apply` + optional `npm run deploy:dev -- all`.
- **`Dev Destroy`** (`.github/workflows/dev-destroy.yml`, environment
  `dev-infra`) — requires typing `DESTROY`, runs `npm run deploy:dev -- teardown`
  then `terraform destroy`.
- **`deploy-dev`** (`.github/workflows/deploy-dev.yml`, environment `dev`) —
  manual app-only subcommands (`all`, `control-plane`, `chart`, `dns`,
  `scenarios`, `frontend`, `status`) against an already-provisioned `dev` stack
  via the read-only-state `module.github_deploy` role.

Notes:

- Pull-request and push CI runs hold no secrets and no AWS role.
- Pushes to `main` that only touch `docs/**`, top-level `*.md` or
  `infra/**/*.md` skip CI. Scenario Markdown is not skipped.
- The deploy job talks to the EKS API over its **public endpoint** from
  GitHub-hosted runners, whose addresses change: keep
  `cluster_endpoint_public_access_cidrs` at its default, or CI deploys fail.
- The role's EKS access entry (cluster admin) is created by the dev apply;
  IAM and EKS access entries are eventually consistent, so a CI run started
  seconds after that apply can fail with `Unauthorized` — re-run it.
- The role decrypts the state object with the state bucket's KMS key, which
  works only if that key's policy delegates to IAM (the default key policy,
  which `bootstrap/terraform-backend` uses). Check once:
  `aws kms get-key-policy --key-id <terraform_state_kms_key_arn> --policy-name default`
  shows the `arn:aws:iam::442359104502:root` statement.

One-time GitHub setup (Settings → Secrets and variables → Actions, all at
repository level, and an environment named `dev`):

| kind | name | value |
|---|---|---|
| variable | `AWS_DEPLOY_ROLE_ARN` | `terraform output github_deploy_role_arn` |
| secret | `RUNNER_SHARED_SECRET` | same value as `.env.dev` |
| secret | `PREVIOUS_RUNNER_SHARED_SECRET` | only during a rotation |

Before the apply, set `github_sub_claim_prefix` in `dev.tfvars` to what
`gh api repos/<owner>/<repo>/actions/oidc/customization/sub` reports as
`sub_claim_prefix` (GitHub's immutable subjects qualify the owner and
repository with their ids; the trust policy accepts both forms).

**Required:** in the `dev` environment set *Deployment branches and tags* to
**Selected branches → `main`**. The AWS role trusts only the `dev`
environment's OIDC subject (`repo:<owner/name>:environment:dev`; a job that
names an environment never gets the branch subject), so this rule is the
only thing that stops another branch from deploying.

`deploy-dev.yml` runs manually (*Run workflow*) with one subcommand (`all`,
`control-plane`, `chart`, `dns`, `scenarios`, `frontend`, `status`) and
requires `AWS_DEPLOY_ROLE_ARN`; the `dev` environment branch rule applies to
every run. `chart` on its own deploys the images already pushed to ECR for
that commit.

### Manual `dev` infrastructure deploy & destroy from GitHub Actions

Two separate manual (`workflow_dispatch`) workflows manage the `infra/aws/environments/dev`
Terraform lifecycle directly from GitHub Actions:

- **`Dev Deploy`** (`.github/workflows/dev-apply.yml`) — runs `terraform plan`
  and `terraform apply` (recommended: run with `plan_only=true` first to review
  the plan) and optionally runs `npm run deploy:dev -- all` (`deploy_app=true`,
  default) to bring up the full `dev` environment in one workflow run.
- **`Dev Destroy`** (`.github/workflows/dev-destroy.yml`) — requires typing
  **`DESTROY`** in the `confirm` input, then runs `npm run deploy:dev -- teardown`
  (uninstalls Helm, waits for the Ingress ALB to delete, removes the `*.dev`
  CNAME) followed by `terraform destroy`.

Both workflows share the `deploy-dev` concurrency group with `deploy-dev.yml`
and run in the dedicated **`dev-infra`** GitHub environment (separate from the
app-only `dev` environment so `deploy-dev.yml` can never assume the stronger
infrastructure role). In *Settings → Environments → `dev-infra`*, restrict
deployment branches to **`main` only** and configure **Required reviewers**.

One-time setup for manual `dev` infra CI:

1. Apply [`infra/aws/bootstrap/dev-infra-ci`](../infra/aws/bootstrap/dev-infra-ci/README.md)
   once locally to create the `learning-lab-dev-infra-ci` OIDC role and the
   `learning-lab-dev-infra-ci-role-boundary` IAM permissions boundary (they live
   outside `environments/dev` so CI can create `dev` from scratch and destroy it
   without destroying itself, while preventing IAM privilege escalation).
2. Configure variables and secrets on the `dev-infra` GitHub environment (or at
   repository level where shared):

| kind | name | value |
|---|---|---|
| variable | `AWS_DEV_INFRA_ROLE_ARN` | `terraform -chdir=infra/aws/bootstrap/dev-infra-ci output -raw dev_infra_ci_role_arn` |
| variable | `AWS_DEV_ROLE_BOUNDARY_ARN` | `terraform -chdir=infra/aws/bootstrap/dev-infra-ci output -raw dev_role_permissions_boundary_arn` |
| variable | `DEV_DNS_ZONE_NAME` | existing Route 53 zone (e.g. `rumothy.com`), if it is a parent of `parent_domain` |
| variable | `DEV_CLUSTER_ADMIN_PRINCIPAL_ARNS` | optional JSON array of extra EKS cluster-admin ARNs (e.g. your local IAM user/role) |
| variable | `DEV_GITHUB_SUB_CLAIM_PREFIX` | optional immutable OIDC subject prefix for `module.github_deploy` |
| variable | `DEV_GATEWAY_ALB_ARN_SUFFIX` | optional ALB suffix from `deploy:dev status` (enables 5xx alarm) |
| variable | `DEV_TFSTATE_REGION` | optional Terraform state bucket region override (defaults to `config/aws-terraform-backends.json`) |
| secret | `DEV_ALERT_EMAIL` | optional SNS alarm & daily budget email (stored as a secret to keep it out of public workflow logs) |
| secret | `RUNNER_SHARED_SECRET` | required when `deploy_app=true` |
| secret | `PREVIOUS_RUNNER_SHARED_SECRET` | optional; only during runner secret rotation |

Trigger from the **Actions** tab or with `gh` (run `plan_only=true` first to
inspect the Terraform plan before applying):

```bash
# 1. Plan only (recommended first check, no changes)
gh workflow run dev-apply.yml --ref main -f plan_only=true

# 2. Apply Terraform + deploy images, control plane, Helm chart, DNS, scenarios, and frontend
gh workflow run dev-apply.yml --ref main

# 3. Tear down Kubernetes/ALB/CNAME and destroy all dev Terraform resources
gh workflow run dev-destroy.yml --ref main -f confirm=DESTROY
```

*(Note: because `dev-apply.yml` runs against an existing Route 53 zone, keep
`create_dns_zone = false` and set `DEV_DNS_ZONE_NAME` when needed. After
bringing `dev` up, set `AWS_DEPLOY_ROLE_ARN` to the `github_deploy_role_arn`
output if you also want to use the app-only `deploy-dev` workflow.)*

## Alarms

The dispatcher publishes `LearningLab/Dispatcher` metrics (Heartbeat,
ActiveSessions, LaunchFailures, LostPods, PodsLaunched) through its Pod
Identity role. LaunchFailures counts sessions that failed to start; LostPods
counts running sessions whose pod disappeared (not alarmed).
`modules/eks-platform/monitoring.tf` turns them into alarms on the
`learning-lab-dev-alerts` SNS topic (subscribe with `alert_email` in
`dev.tfvars` — required, or the alarms reach nobody; confirm the email once):
dispatcher heartbeat missing for 10 min, ≥ 3 launch failures in 15 min,
gateway ALB 5xx (once `gateway_alb_arn_suffix` is set from
`deploy:dev status`), and an AWS Budgets daily cost guard
(`daily_cost_budget_usd`, default $10, on actual spend; AWS does not support
forecasted alerts on daily budgets).

Order matters on the first rollout: the heartbeat alarm treats missing data
as breaching, so it goes to ALARM (and emails) right after `infra:dev:apply`
and stays there until a chart with metrics enabled is deployed and the
dispatcher has published for a few minutes; it then sends OK. Apply, then
deploy promptly (or expect that one alarm).

`account-security` has its CloudTrail security alarms enabled in config
(`enable_learning_lab_alarms=true`; apply that root once). Expect them to
fire during the rollout itself — IAM, CloudWatch, SNS and security-group
change alarms on the dev apply and on the security groups the ALB
controller manages, and denied-API-call alarms while the CI role is new.

## TTL safety nets

The dispatcher expires sessions and deletes pods as part of its tick. Two
independent backstops cover the dispatcher being down: an EventBridge schedule
(the `sweep` Lambda → `sessions.sweep`, every 5 min; failed runs go to the
`learning-lab-dev-sweep-dlq` queue) expires sessions past
their TTL and errors sessions stuck in `requested`/`starting` while no
heartbeat has arrived, and the in-cluster `llp-reaper` CronJob
(`runner/dispatcher/reaper.mjs`, every 5 min, no control-plane access; its own
`llp-reaper` Role can only get/list/delete pods in `sessions`) deletes pods
past their `learning-lab/expires-at` annotation or left in Failed/Succeeded.
Past-TTL sessions are found per live status (never through a global expiry
index that ended sessions would crowd out). A `starting` session whose pod
was removed (e.g. by the reaper after it failed) is errored once the startup
timeout has passed instead of being relaunched. `kubectl -n learning-lab get
jobs -l app.kubernetes.io/name=llp-reaper` lists the reaper runs.

## Operating

- `npm run deploy:dev -- status` — pods in both namespaces, the Ingress, dispatcher log tail.
- `kubectl --context learning-lab-dev -n sessions get pods` — one pod per session; `describe` a pod stuck in `Init` to see the bundle download.
- Network policies: sessions may be reached only by the gateway and may only
  talk to the internet (RFC 1918, link-local and CGNAT ranges excluded) plus
  cluster DNS. Auto Mode enforces this **only** with the ConfigMap above. On
  Auto Mode CoreDNS is not a `k8s-app=kube-dns` pod, so the egress policy
  also allows `<service CIDR>.10` on port 53 (`sessions.dnsServiceIp`, from
  the Terraform output `cluster_dns_ip`). Verify on the first deploy:
  - `kubectl --context learning-lab-dev -n kube-system get configmap amazon-vpc-cni -o yaml` shows the flag;
  - a session pod becomes Ready (kubelet probes still pass with the ingress policy) and `getent hosts registry.npmjs.org` works in its terminal;
  - from a session terminal, `curl -m 3 http://<another session pod IP>:7000/healthz` and `curl -m 3 http://llp-gateway.learning-lab:8080/` both time out.
- The gateway runs two replicas spread across nodes with a
  PodDisruptionBudget (`minAvailable: 1`); each pod sleeps 15 s in `preStop`
  so the ALB deregisters it before it stops. Its HTTP keep-alive timeout
  (3605 s) is longer than the ALB idle timeout (3600 s) so the ALB never
  reuses a connection the gateway closed.
- Control-plane application logs: CloudWatch `/aws/lambda/learning-lab-dev-control-plane-{api,sweep,stream-publisher,admin}`. A 500 answers only a `requestId`; the log line with that id has the error.
- Two queues should stay empty: `learning-lab-dev-sweep-dlq` and `learning-lab-dev-stream-publisher-dlq` (realtime updates that could not be published; the UI polls anyway).
- EKS control-plane logs: CloudWatch `/aws/eks/learning-lab-dev/cluster` (api, audit, authenticator; 14 days).
- Tear down in this order (the Ingress-created ALB and its security groups
  block the VPC, subnet and certificate deletes, and the zone cannot be
  deleted while the `*.dev` CNAME is in it):

  ```bash
  npm run deploy:dev -- teardown    # helm uninstall → wait for the Ingress and ALB to go → delete the *.dev CNAME
  npm run infra:dev:destroy         # buckets and ECR repositories are force_destroy; nothing has deletion protection
  ```

  The control plane is in the same root, so this also deletes the Cognito
  accounts and every session and progress record in DynamoDB
  ([ADR 0008](decisions/0008-aws-serverless-control-plane-and-cognito.md#trade-offs--mitigations)).

  This leaves `account-security` (CloudTrail, alarms, alert emails) and the
  state backend running. Deploys are strictly manual, so nothing redeploys
  automatically until `Dev Deploy` or `deploy-dev` is triggered again.
  For a full removal see
  [Full teardown](../infra/aws/README.md#full-teardown).

## Known gaps (tracked in ROADMAP)

- Image layers come from S3 through the gateway endpoint, but ECR API calls (`ecr.api`, `ecr.dkr`) go through the NAT gateways; interface endpoints would cut that once traffic warrants it.
- `account-security` still checks the GuardDuty ECS Fargate agent setting (ECS leftover); replace it with the EKS runtime agent check once GuardDuty EKS Runtime Monitoring is enabled for this cluster.
