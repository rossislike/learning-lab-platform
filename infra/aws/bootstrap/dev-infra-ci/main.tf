# One-time bootstrap root: creates the GitHub Actions OIDC IAM role that runs
# manual `terraform apply`, `npm run deploy:dev`, `npm run deploy:dev -- teardown`,
# and `terraform destroy` for `infra/aws/environments/dev` via
# `.github/workflows/dev-apply.yml` and `.github/workflows/dev-destroy.yml`.
#
# Why a separate bootstrap root:
#   `module.github_deploy` lives inside `environments/dev`: it does not exist
#   while `dev` is torn down and cannot destroy itself. This role lives outside
#   `environments/dev` so `dev` can be provisioned from zero and torn down
#   cleanly from GitHub Actions.
#
# Security boundaries & honest AWS-level scope limits:
# - OIDC trust policy allows ONLY the repository's dedicated `dev-infra` GitHub
#   environment (separate from the app-only `dev` environment used by
#   `deploy-dev.yml`). REQUIRED in GitHub Settings -> Environments -> `dev-infra`:
#     1. Restrict deployment branches to `main` only.
#     2. Configure Required reviewers before jobs can run.
# - Uses AWS-managed `PowerUserAccess` (broad non-IAM AWS service access
#   across the account, gated by `dev-infra` branch/reviewer protection) paired
#   with an inline IAM policy scoped to `learning-lab-dev-*` roles.
# - Every `learning-lab-dev-*` IAM role created or modified by this role MUST
#   attach `aws_iam_policy.dev_role_boundary`, preventing IAM privilege
#   escalation to account admin via inline role policies + `iam:PassRole`.
# - Explicit Deny statements protect non-dev Terraform state keys, the shared
#   state bucket and KMS key, the GitHub OIDC provider, the permissions
#   boundary policy, and this role itself.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

data "aws_iam_openid_connect_provider" "existing" {
  count = var.create_github_oidc_provider ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}

resource "aws_iam_openid_connect_provider" "github" {
  count           = var.create_github_oidc_provider ? 1 : 0
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = var.github_oidc_thumbprints
}

locals {
  oidc_host         = "token.actions.githubusercontent.com"
  oidc_provider_arn = var.create_github_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.existing[0].arn
  sub_prefixes      = distinct(compact(["repo:${var.github_repository}", var.github_sub_claim_prefix]))
  subjects          = [for prefix in local.sub_prefixes : "${prefix}:environment:${var.github_environment}"]
  partition         = data.aws_partition.current.partition
  account_id        = data.aws_caller_identity.current.account_id
  dev_prefix        = "learning-lab-dev"

  common_tags = {
    Environment = "dev-infra-ci"
    ManagedBy   = "terraform"
    Project     = "learning-lab-platform"
    Root        = "bootstrap/dev-infra-ci"
  }
}

check "expected_account" {
  assert {
    condition     = data.aws_caller_identity.current.account_id == var.expected_aws_account_id
    error_message = "The active AWS account does not match expected_aws_account_id."
  }
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [local.oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:sub"
      values   = local.subjects
    }
  }
}

resource "aws_iam_role" "dev_infra_ci" {
  name                 = var.role_name
  assume_role_policy   = data.aws_iam_policy_document.assume.json
  max_session_duration = 7200
}

# PowerUserAccess grants broad non-IAM access to AWS services needed to apply
# and destroy environments/dev (VPC, EKS Auto Mode, ECR, ACM, Route 53, S3,
# CloudFront, Cognito, DynamoDB, API Gateway, Lambda, AppSync Events,
# EventBridge Scheduler, SQS, Secrets Manager, SNS, CloudWatch, Budgets)
# without granting IAM permissions. Blast radius is gated by the dedicated
# `dev-infra` GitHub environment (`main` + Required reviewers) and the explicit
# state/IAM/OIDC denials below.
resource "aws_iam_role_policy_attachment" "power_user" {
  role       = aws_iam_role.dev_infra_ci.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/PowerUserAccess"
}

# Permissions boundary mandatory on every `learning-lab-dev-*` role created or
# updated by this CI role. Allows all non-IAM/non-Org/non-Account AWS services
# (so AWS-managed EKS Auto Mode policies, control-plane Lambdas, and
# github-deploy work without missing-action drift) plus the minimal IAM actions
# EKS Auto Mode requires (`iam:PassRole` on `learning-lab-dev-*` to EC2,
# ephemeral node instance profiles, and EKS/ELB/Spot/AutoScaling service-linked
# roles), while blocking IAM privilege escalation, lateral `sts:AssumeRole`,
# non-dev Terraform state access, and state backend tampering.
data "aws_iam_policy_document" "dev_role_boundary" {
  statement {
    sid = "AllowDevRoleServices"
    not_actions = [
      "iam:*",
      "organizations:*",
      "account:*",
      "sts:AssumeRole",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "AllowEksAutoModePassNodeRole"
    actions   = ["iam:PassRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/${local.dev_prefix}-*"]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ec2.amazonaws.com"]
    }
  }

  statement {
    sid = "AllowEksAutoModeInstanceProfiles"
    actions = [
      "iam:CreateInstanceProfile",
      "iam:DeleteInstanceProfile",
      "iam:GetInstanceProfile",
      "iam:AddRoleToInstanceProfile",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:TagInstanceProfile",
    ]
    resources = ["arn:${local.partition}:iam::${local.account_id}:instance-profile/*"]
  }

  statement {
    sid       = "AllowEksAutoModeServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/*"]

    condition {
      test     = "StringEquals"
      variable = "iam:AWSServiceName"
      values = [
        "eks.amazonaws.com",
        "eks-nodegroup.amazonaws.com",
        "elasticloadbalancing.amazonaws.com",
        "autoscaling.amazonaws.com",
        "spot.amazonaws.com",
      ]
    }
  }

  statement {
    sid    = "DenyNonDevTerraformStateObjects"
    effect = "Deny"
    actions = [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:DeleteObjectVersion",
    ]
    resources = [
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/production/*",
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/account-security/*",
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/sandboxes/*",
    ]
  }

  statement {
    sid    = "DenyStateBackendTampering"
    effect = "Deny"
    actions = [
      "s3:DeleteBucket",
      "s3:PutBucketPolicy",
      "s3:DeleteBucketPolicy",
      "s3:PutBucketVersioning",
      "s3:PutLifecycleConfiguration",
      "s3:DeleteBucketLifecycle",
      "s3:PutBucketEncryption",
      "s3:PutBucketPublicAccessBlock",
      "kms:DisableKey",
      "kms:ScheduleKeyDeletion",
      "kms:PutKeyPolicy",
      "kms:RevokeGrant",
      "kms:DeleteAlias",
      "kms:UpdateAlias",
    ]
    resources = [
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}",
      var.terraform_state_kms_key_arn,
    ]
  }
}

resource "aws_iam_policy" "dev_role_boundary" {
  name        = "${var.role_name}-role-boundary"
  description = "Permissions boundary capping IAM and Terraform-state privileges of learning-lab-dev-* roles."
  policy      = data.aws_iam_policy_document.dev_role_boundary.json
}

data "aws_iam_policy_document" "dev_infra_iam" {
  # Every learning-lab-dev-* role created or bounded by this CI role must attach
  # dev_role_boundary, preventing IAM privilege escalation.
  statement {
    sid = "DevIamBoundedRoles"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePermissionsBoundary",
    ]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/${local.dev_prefix}-*",
    ]

    condition {
      test     = "ArnEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.dev_role_boundary.arn]
    }
  }

  # Manage only `learning-lab-dev-*` IAM roles provisioned by environments/dev.
  statement {
    sid = "DevIamRoles"
    actions = [
      "iam:DeleteRole",
      "iam:GetRole",
      "iam:UpdateRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:ListRoleTags",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
      "iam:PutRolePolicy",
      "iam:GetRolePolicy",
      "iam:DeleteRolePolicy",
    ]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/${local.dev_prefix}-*",
    ]
  }

  statement {
    sid    = "DenyPermissionsBoundaryBypass"
    effect = "Deny"
    actions = [
      "iam:DeleteRolePermissionsBoundary",
      "iam:CreatePolicy",
      "iam:CreatePolicyVersion",
      "iam:DeletePolicy",
      "iam:DeletePolicyVersion",
      "iam:SetDefaultPolicyVersion",
    ]
    resources = ["*"]
  }

  statement {
    sid    = "DenyWrongPermissionsBoundary"
    effect = "Deny"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePermissionsBoundary",
    ]
    resources = ["*"]

    condition {
      test     = "ArnNotEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.dev_role_boundary.arn]
    }
  }

  # Restrict managed policy attachments to the exact AWS-managed policies used
  # by EKS Auto Mode cluster/node roles and control-plane Lambda roles.
  statement {
    sid = "DevIamManagedPolicies"
    actions = [
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
    ]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/${local.dev_prefix}-*",
    ]

    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values = [
        "arn:${local.partition}:iam::aws:policy/AmazonEKSClusterPolicy",
        "arn:${local.partition}:iam::aws:policy/AmazonEKSComputePolicy",
        "arn:${local.partition}:iam::aws:policy/AmazonEKSBlockStoragePolicy",
        "arn:${local.partition}:iam::aws:policy/AmazonEKSLoadBalancingPolicy",
        "arn:${local.partition}:iam::aws:policy/AmazonEKSNetworkingPolicy",
        "arn:${local.partition}:iam::aws:policy/AmazonEKSWorkerNodeMinimalPolicy",
        "arn:${local.partition}:iam::aws:policy/AmazonEC2ContainerRegistryPullOnly",
        "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        "arn:${local.partition}:iam::aws:policy/AWSXRayDaemonWriteAccess",
      ]
    }
  }

  statement {
    sid       = "DevIamPassRole"
    actions   = ["iam:PassRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/${local.dev_prefix}-*"]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values = [
        "eks.amazonaws.com",
        "ec2.amazonaws.com",
        "pods.eks.amazonaws.com",
        "lambda.amazonaws.com",
        "scheduler.amazonaws.com",
      ]
    }
  }

  # Needed by module.github_deploy's data.aws_iam_openid_connect_provider(url=...) lookup.
  statement {
    sid       = "ListGitHubOidcProviders"
    actions   = ["iam:ListOpenIDConnectProviders"]
    resources = ["*"]
  }

  statement {
    sid       = "ReadGitHubOidcProvider"
    actions   = ["iam:GetOpenIDConnectProvider"]
    resources = [local.oidc_provider_arn]
  }

  statement {
    sid    = "DenyOidcProviderModification"
    effect = "Deny"
    actions = [
      "iam:DeleteOpenIDConnectProvider",
      "iam:UpdateOpenIDConnectProviderThumbprint",
      "iam:RemoveClientIDFromOpenIDConnectProvider",
      "iam:AddClientIDToOpenIDConnectProvider",
    ]
    resources = [local.oidc_provider_arn]
  }

  # AWS services (EKS, ELB, AutoScaling, etc.) may require service-linked roles on first create.
  statement {
    sid       = "CreateRequiredServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/*"]

    condition {
      test     = "StringEquals"
      variable = "iam:AWSServiceName"
      values = [
        "eks.amazonaws.com",
        "eks-nodegroup.amazonaws.com",
        "elasticloadbalancing.amazonaws.com",
        "autoscaling.amazonaws.com",
        "spot.amazonaws.com",
      ]
    }
  }

  # Protect non-dev Terraform state objects in the shared state bucket without
  # blocking access to dev's own bundles/frontend S3 buckets.
  statement {
    sid    = "DenyNonDevTerraformStateObjects"
    effect = "Deny"
    actions = [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:DeleteObjectVersion",
    ]
    resources = [
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/production/*",
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/account-security/*",
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/sandboxes/*",
    ]
  }

  # Explicitly protect the state bucket itself and its KMS key from destructive changes.
  statement {
    sid    = "DenyStateBackendTampering"
    effect = "Deny"
    actions = [
      "s3:DeleteBucket",
      "s3:PutBucketPolicy",
      "s3:DeleteBucketPolicy",
      "s3:PutBucketVersioning",
      "s3:PutLifecycleConfiguration",
      "s3:DeleteBucketLifecycle",
      "s3:PutBucketEncryption",
      "s3:PutBucketPublicAccessBlock",
      "kms:DisableKey",
      "kms:ScheduleKeyDeletion",
      "kms:PutKeyPolicy",
      "kms:RevokeGrant",
      "kms:DeleteAlias",
      "kms:UpdateAlias",
    ]
    resources = [
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}",
      var.terraform_state_kms_key_arn,
    ]
  }

  # Prevent this role from modifying or deleting itself or its boundary policy.
  statement {
    sid    = "DenySelfModification"
    effect = "Deny"
    actions = [
      "iam:*",
    ]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/${var.role_name}",
      aws_iam_policy.dev_role_boundary.arn,
    ]
  }
}

resource "aws_iam_role_policy" "dev_infra_iam" {
  name   = "dev-infra-iam"
  role   = aws_iam_role.dev_infra_ci.id
  policy = data.aws_iam_policy_document.dev_infra_iam.json
}
