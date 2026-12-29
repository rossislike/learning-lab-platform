# Control Plane Module (Option 4 Serverless)

Provisions the AWS-native serverless control plane and authentication stack replacing Convex Cloud and Clerk (ADR 0008):

- **Amazon Cognito User Pool** (`ESSENTIALS` tier, Managed Login v2, public PKCE SPA client with 5-minute access tokens, default branding, email changes verified first, `operators` group)
- **Amazon DynamoDB** single table (`PAY_PER_REQUEST`, `PK`/`SK` + `GSI1`..`GSI3`, TTL, `NEW_AND_OLD_IMAGES` Stream)
- **Amazon API Gateway HTTP API v2** (CORS allowlist, Cognito JWT authorizer requiring the `openid` scope on `/api/v1/*`, shared-secret runner routes on `/api/*`, `AWS_IAM` runner routes on `/api/iam/*` for `allowed_runner_iam_arns` only, throttling, access logs)
- **AWS Lambda** (`api`, `sweep`, `streamPublisher`, IAM-only `admin`) on `nodejs22.x` (`arm64`) with X-Ray tracing and least-privilege IAM
- **AWS AppSync Events** API + `default` channel namespace fed by DynamoDB Streams (Transactional Outbox via CDC, filtered to the published item types) with SQS DLQ
- **Amazon EventBridge Scheduler** 5-minute schedule invoking the `sweep` Lambda; undelivered and failed invocations go to an SQS DLQ
- **AWS Secrets Manager** secret container for `RUNNER_SHARED_SECRET` (secret value written at deploy time, never stored in Terraform state)

## Requirements

| Name | Version |
|------|---------|
| terraform | >= 1.10.0 |
| aws | ~> 6.0 |

## Usage

```hcl
module "control_plane" {
  source = "../../modules/control-plane"

  name        = "learning-lab-dev"
  environment = "dev"
  aws_region  = "us-east-2"
  app_url     = "https://app.dev.example.com"

  # Keep it equal to sessions.maxPods of the Helm chart.
  max_active_sessions = 20
}
```

## Testing

```bash
terraform -chdir=infra/aws/modules/control-plane init -backend=false
terraform -chdir=infra/aws/modules/control-plane test
```
