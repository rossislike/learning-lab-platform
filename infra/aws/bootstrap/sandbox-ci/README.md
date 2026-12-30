# Sandbox CI OIDC Role Bootstrap

One-time Terraform root that provisions the `learning-lab-sandbox-ci` IAM role
and its `learning-lab-sandbox-ci-role-boundary` permissions boundary used by
`.github/workflows/sandbox-deploy.yml` and `.github/workflows/sandbox-destroy.yml`
via GitHub OIDC.

## Security model & scope limits

- **OIDC trust:** trusts only the repository's `sandbox` GitHub environment
  (`workflow_dispatch` only; never unapproved pull requests from forks).
- **Prefix isolation:** state objects (`learning-lab-platform/sandboxes/*`),
  DynamoDB tables, Lambda functions, IAM roles, SQS queues, Secrets Manager
  secrets, EventBridge schedules, and CloudWatch log groups are strictly scoped
  to `llp-sbx-*`.
- **Permissions boundary:** every `llp-sbx-*` Lambda and Scheduler role created
  by `sandbox-ci` MUST attach `sandbox_role_permissions_boundary_arn`, capping
  effective runtime permissions and blocking privilege escalation to account
  admin.
- **AWS-level API limits:** AWS IAM does not support name-prefix resource
  scoping for API Gateway v2, Cognito User Pools, AppSync Events APIs, Lambda
  Event Source Mappings, CloudWatch Log Delivery, or `s3:ListBucket` on the
  shared state bucket. In a shared AWS account, configure **Required
  reviewers** on the `sandbox` GitHub environment so only trusted maintainers
  can run the workflow.

## Apply once

```bash
cp infra/aws/bootstrap/sandbox-ci/terraform.tfvars.example infra/aws/bootstrap/sandbox-ci/terraform.tfvars
# Edit terraform_state_bucket, terraform_state_kms_key_arn, and optional github_sub_claim_prefix
terraform -chdir=infra/aws/bootstrap/sandbox-ci init
terraform -chdir=infra/aws/bootstrap/sandbox-ci apply
terraform -chdir=infra/aws/bootstrap/sandbox-ci output -raw sandbox_ci_role_arn
terraform -chdir=infra/aws/bootstrap/sandbox-ci output -raw sandbox_role_permissions_boundary_arn
```

Then configure the GitHub repository (`docs/sandbox-environment.md`).
