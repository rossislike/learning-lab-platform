# Dev Infrastructure CI OIDC Role Bootstrap

One-time Terraform root that provisions the `learning-lab-dev-infra-ci` IAM
role assumed by `.github/workflows/dev-apply.yml` (**Dev Deploy**) and
`.github/workflows/dev-destroy.yml` (**Dev Destroy**) via GitHub OIDC.

This role lives outside `infra/aws/environments/dev` so GitHub Actions can
provision `dev` from scratch and tear it down completely without the role
destroying itself.

## Security requirements

The role trusts **only** the repository's `dev-infra` GitHub environment. In
GitHub (*Settings → Environments → `dev-infra`*):
1. Restrict **Deployment branches and tags** to **`main` only** (**REQUIRED**).
2. Configure **Required reviewers** (**REQUIRED**) so manual `Dev Deploy` and
   `Dev Destroy` runs require explicit maintainer approval.

## Apply once

```bash
cp infra/aws/bootstrap/dev-infra-ci/terraform.tfvars.example infra/aws/bootstrap/dev-infra-ci/terraform.tfvars
# Fill in terraform_state_bucket and terraform_state_kms_key_arn.
# If GitHub immutable OIDC subjects are enabled on the repo, also set
# github_sub_claim_prefix (from `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`).
terraform -chdir=infra/aws/bootstrap/dev-infra-ci init
terraform -chdir=infra/aws/bootstrap/dev-infra-ci apply
terraform -chdir=infra/aws/bootstrap/dev-infra-ci output -raw dev_infra_ci_role_arn
terraform -chdir=infra/aws/bootstrap/dev-infra-ci output -raw dev_role_permissions_boundary_arn
```

Then set `AWS_DEV_INFRA_ROLE_ARN` and `AWS_DEV_ROLE_BOUNDARY_ARN` on the
`dev-infra` GitHub environment (see `docs/dev-environment.md`).
