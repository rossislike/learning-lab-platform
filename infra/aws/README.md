# AWS infrastructure

Terraform for the `dev` environment (ADR 0007) in account `442359104502`,
region `us-east-2`. The Kubernetes execution model is ADR 0005.

**None of these roots is deployed right now.** `environments/dev` was
destroyed on 2026-10-30, `account-security` and `bootstrap/terraform-backend`
on 2026-11-23. [Full teardown](#full-teardown) lists the little that is left
in the account, and [Bringing it back](#bringing-it-back) is the way back.

| Root / module | Status | Purpose |
|---|---|---|
| [`bootstrap/terraform-backend`](bootstrap/terraform-backend/README.md) | destroyed 2026-11-23 | Private, versioned, KMS-encrypted state bucket with native S3 locking. State keys are listed in [`config/aws-terraform-backends.json`](../../config/aws-terraform-backends.json). |
| [`bootstrap/dev-infra-ci`](bootstrap/dev-infra-ci/README.md) | written (dev infra CI) | GitHub OIDC IAM role (`learning-lab-dev-infra-ci`) and role permissions boundary trusting the dedicated `dev-infra` GitHub environment (`main` only + Required reviewers) for manual `.github/workflows/dev-apply.yml` and `.github/workflows/dev-destroy.yml`. |
| [`bootstrap/sandbox-ci`](bootstrap/sandbox-ci/README.md) | written (sandbox CI) | GitHub OIDC IAM role (`learning-lab-sandbox-ci`) scoped to `llp-sbx-*` resources and `sandboxes/*` state keys for `.github/workflows/sandbox-deploy.yml` and `.github/workflows/sandbox-destroy.yml`. |
| [`account-security`](account-security/README.md) | destroyed 2026-11-23 | CloudTrail, GuardDuty, account-level metric filters and the matching CloudWatch alarms (`enable_learning_lab_alarms=true` since Phase 6). |
| `modules/github-deploy` | optional legacy (Phase 6, disabled by default) | Legacy app-only GitHub Actions deploy role for dev (`enable_legacy_github_deploy_role = true`): ECR push, read-only Terraform state, bundle/frontend buckets, CloudFront invalidation, the `*.dev` Route 53 record, `eks:DescribeCluster` (+ a cluster-admin access entry from the dev root). Trusts only the `dev` GitHub environment (`main` only) via the account-level OIDC provider. Unused by the unified `Dev Deploy` / `Dev Destroy` workflows, which use `bootstrap/dev-infra-ci`. |
| `modules/eks-platform` | written (Phase 5) | VPC (2 AZ, NAT per AZ, S3 gateway endpoint), EKS Auto Mode cluster (Kubernetes 1.37, standard support only, `general-purpose` + `system` pools, control-plane logs; outputs the service CIDR for the sessions DNS egress rule), ECR repositories, ACM wildcard certificates (`us-east-2` for the ALB, `us-east-1` for CloudFront) validated in Route 53, scenario-bundle bucket, EKS Pod Identity role for the dispatcher (`s3:GetObject` on `scenarios/*/bundles/sha256/*` only), S3 + CloudFront (OAC) frontend with `app.<env>.<domain>` alias records. |
| [`modules/control-plane`](modules/control-plane/README.md) | written (ADR 0008), not applied yet | Cognito user pool, DynamoDB table, API Gateway HTTP API, the control-plane Lambdas, AppSync Events, EventBridge Scheduler and the Secrets Manager container for the runner secret. Tested offline with `npm run infra:test`. |
| `environments/dev` | destroyed 2026-10-30 | The single hosted root. State key `learning-lab-platform/dev/terraform.tfstate`. Deletion protection off: destroying it also deletes the Cognito accounts and all progress in DynamoDB ([why one root](../../docs/decisions/0008-aws-serverless-control-plane-and-cognito.md#trade-offs--mitigations)). `npm run infra:dev:init|plan|apply|destroy` (`create_dns_zone` needs a targeted zone apply first; run `npm run deploy:dev -- teardown` before destroy); runbook in [`docs/dev-environment.md`](../../docs/dev-environment.md). Commit its `.terraform.lock.hcl` after the first init. |
| `environments/sandbox` | disposable per-branch | Serverless control-plane-only sandbox (`modules/control-plane` only, no EKS/VPC/DNS). State key `learning-lab-platform/sandboxes/<slug>/terraform.tfstate`. Driven by `.github/workflows/sandbox-deploy.yml` / `.github/workflows/sandbox-destroy.yml` or `npm run sandbox:deploy` / `sandbox:dev` / `sandbox:test` / `sandbox:destroy`; runbook in [`docs/sandbox-environment.md`](../../docs/sandbox-environment.md). |

Kubernetes manifests are not Terraform: the dispatcher, gateway, namespaces,
RBAC, quotas, and network policies ship as a Helm chart in
`deploy/helm/learning-lab` (Phase 3) and are applied to kind and EKS alike.

Note: the bootstrap `environment` variable still carries the old
`staging`/`production` enum; it is only used for the state bucket name.

```bash
npm run infra:fmt
npm run infra:test            # modules/control-plane and modules/eks-platform with mock providers (terraform init -backend=false in each first)
npm run infra:validate        # each root must be `terraform init`ed first (dev: npm run infra:dev:init)
```

The `*.<env>.<domain>` record that points session hosts at the gateway's ALB
is not Terraform: `npm run deploy:dev -- dns` writes it once the Ingress
exists, and `npm run deploy:dev -- teardown` removes it (with the ALB)
before `infra:dev:destroy`. Everything else the deploy script needs is read from
`terraform output -json` in `environments/dev`.

## Full teardown

Use an administrator identity and destroy in this order; each root's state
lives in the bucket the last step removes.

1. **GitHub**: unset `AWS_DEV_INFRA_ROLE_ARN` on `dev-infra` to block manual
   `Dev Deploy` runs while tearing down the account (Required reviewers only
   pauses runs for approval rather than blocking them).
2. **`environments/dev`**: `npm run deploy:dev -- teardown`, then
   `npm run infra:dev:destroy` ([runbook](../../docs/dev-environment.md)).
3. **`account-security`**: see
   [its README](account-security/README.md#teardown). The alarms, the alert
   topic and the CloudTrail live here, not in `dev`, so they keep running
   (and keep emailing) until this root is destroyed.
4. **`bootstrap/terraform-backend`**: see
   [its README](bootstrap/terraform-backend/README.md#teardown).

Not removed by any of this:

- The account-level GitHub OIDC provider, when roles of other projects trust
  it. On 2026-11-23 it was taken out of the `account-security` state and left
  in AWS for that reason.
- The three KMS keys (CloudTrail, security alerts, Terraform state), until
  their 30-day deletion window ends.
- The pre-existing `rumo-claims-trail`, which this repository never managed.
- GitHub: the secret `RUNNER_SHARED_SECRET`, the `dev-infra` environment (and
  legacy `dev` environment if previously created), and `CONVEX_DEPLOY_KEY`,
  which nothing uses since ADR 0008. Delete the unused key; delete or rotate
  the other if the project is not coming back.
- What the control plane used before ADR 0008: the Convex deployment, the
  Clerk instance and its DNS records under the parent domain.

## Bringing it back

A new bootstrap recreates the state bucket under the same name but with a
**new KMS key**, and the old key's ARN is written down in several places.
Until step 2 is done, `config/aws-terraform-backends.json` names a bucket and
a key that no longer exist.

1. Bootstrap the backend
   ([Bootstrap](bootstrap/terraform-backend/README.md#bootstrap)).
2. Copy the new `state_kms_key_arn` output into `kmsKeyId` in
   [`config/aws-terraform-backends.json`](../../config/aws-terraform-backends.json)
   (CI builds its backend config from it) and into the default of
   `terraform_state_kms_key_arn` in `environments/dev/variables.tf` (the
   deploy role's KMS permissions), and commit both.
3. Refill the ignored `account-security/account-security.s3.tfbackend` and
   `environments/dev/dev.s3.tfbackend` from the `runner_backend_config`
   output; the copies left on a machine from before the teardown hold the old
   key. Run `init` with `-reconfigure` in a root that was initialised before.
4. Apply `account-security`, importing the GitHub OIDC provider first if it
   is still in the account ([Usage](account-security/README.md#usage)).
5. Apply `bootstrap/dev-infra-ci` once, configure the `dev-infra` GitHub
   environment variables/secrets
   ([GitHub setup](../../docs/dev-environment.md#ci-and-manual-deploys-to-dev)),
   and trigger **Dev Deploy** (`dev-apply.yml`, `step=all`) — or apply and
   deploy `dev` locally ([runbook](../../docs/dev-environment.md)).

The staging and production roots, the ECS/Fargate module, the egress proxy,
and the disposable validation root were removed on 2026-10-22 (git history up to
and including commit `11916e0` has them).
