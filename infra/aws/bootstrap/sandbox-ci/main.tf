# One-time bootstrap root: creates the GitHub Actions OIDC IAM role that
# provisions, updates, tests, and destroys branch-linked serverless sandboxes
# (`llp-sbx-*`) via `.github/workflows/sandbox-deploy.yml` and
# `.github/workflows/sandbox-destroy.yml`.
#
# Security boundaries & honest AWS-level scope limits:
# - Trust policy allows ONLY the repository's `sandbox` GitHub environment
#   (workflow_dispatch only; never unapproved pull requests from forks).
# - State objects (`learning-lab-platform/sandboxes/*`), DynamoDB, Lambda
#   functions, IAM roles, SQS, Secrets Manager, Scheduler, and Log Groups are
#   strictly scoped to the `llp-sbx-*` prefix.
# - Every `llp-sbx-*` IAM role created by this CI role MUST attach the
#   `sandbox_role_boundary` permissions boundary (`iam:PermissionsBoundary`),
#   preventing privilege escalation to account admin via inline role policies +
#   `iam:PassRole` + `lambda:InvokeFunction`.
# - AWS IAM does NOT support name-prefix resource scoping for API Gateway v2,
#   Cognito User Pools, AppSync Events APIs, Lambda Event Source Mappings,
#   CloudWatch Log Delivery (`logs:PutResourcePolicy`), or `s3:ListBucket` on
#   the shared state bucket. In a shared AWS account, treat the `sandbox`
#   GitHub environment as trusted maintainer-only and require **Required
#   reviewers** on the `sandbox` environment in GitHub repository settings.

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
  region            = var.aws_region
  sandbox_prefix    = "llp-sbx-"

  common_tags = {
    Environment = "sandbox-ci"
    ManagedBy   = "terraform"
    Project     = "learning-lab-platform"
    Root        = "bootstrap/sandbox-ci"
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

resource "aws_iam_role" "sandbox_ci" {
  name                 = var.role_name
  assume_role_policy   = data.aws_iam_policy_document.assume.json
  max_session_duration = 3600
}

# Permissions boundary attached to every `llp-sbx-*` Lambda and Scheduler role.
# Caps effective runtime permissions even if an inline role policy is widened,
# preventing IAM privilege escalation from sandbox CI to account admin.
data "aws_iam_policy_document" "sandbox_role_boundary" {
  statement {
    sid = "SandboxBoundaryLogs"
    actions = [
      "logs:CreateLogGroup",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "arn:${local.partition}:logs:${local.region}:${local.account_id}:log-group:/aws/lambda/${local.sandbox_prefix}*",
      "arn:${local.partition}:logs:${local.region}:${local.account_id}:log-group:/aws/lambda/${local.sandbox_prefix}*:*",
    ]
  }

  statement {
    sid = "SandboxBoundaryXRay"
    actions = [
      "xray:PutTraceSegments",
      "xray:PutTelemetryRecords",
      "xray:GetSamplingRules",
      "xray:GetSamplingTargets",
      "xray:GetSamplingStatisticSummaries",
    ]
    resources = ["*"]
  }

  statement {
    sid = "SandboxBoundaryDynamoDb"
    actions = [
      "dynamodb:ConditionCheckItem",
      "dynamodb:DeleteItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:UpdateItem",
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams",
    ]
    resources = [
      "arn:${local.partition}:dynamodb:${local.region}:${local.account_id}:table/${local.sandbox_prefix}*",
      "arn:${local.partition}:dynamodb:${local.region}:${local.account_id}:table/${local.sandbox_prefix}*/index/*",
      "arn:${local.partition}:dynamodb:${local.region}:${local.account_id}:table/${local.sandbox_prefix}*/stream/*",
    ]
  }

  statement {
    sid       = "SandboxBoundarySecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["arn:${local.partition}:secretsmanager:${local.region}:${local.account_id}:secret:${local.sandbox_prefix}*"]
  }

  statement {
    sid       = "SandboxBoundarySqs"
    actions   = ["sqs:SendMessage"]
    resources = ["arn:${local.partition}:sqs:${local.region}:${local.account_id}:${local.sandbox_prefix}*"]
  }

  statement {
    sid       = "SandboxBoundaryAppSyncPublish"
    actions   = ["appsync:EventPublish"]
    resources = ["arn:${local.partition}:appsync:${local.region}:${local.account_id}:apis/*"]
  }

  statement {
    sid       = "SandboxBoundaryLambdaInvoke"
    actions   = ["lambda:InvokeFunction"]
    resources = ["arn:${local.partition}:lambda:${local.region}:${local.account_id}:function:${local.sandbox_prefix}*"]
  }
}

resource "aws_iam_policy" "sandbox_role_boundary" {
  name        = "${var.role_name}-role-boundary"
  description = "Permissions boundary capping runtime permissions of branch sandbox Lambda and Scheduler IAM roles."
  policy      = data.aws_iam_policy_document.sandbox_role_boundary.json
}

data "aws_iam_policy_document" "sandbox_ci" {
  # Isolated Terraform state + native S3 lockfiles under sandboxes/* only.
  statement {
    sid = "SandboxStateObjects"
    actions = [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:PutObject",
      "s3:DeleteObject",
    ]
    resources = [
      "arn:${local.partition}:s3:::${var.terraform_state_bucket}/learning-lab-platform/sandboxes/*",
    ]
  }

  # Terraform's S3 backend calls ListObjectsV2 during init/locking without
  # guaranteeing a restricted s3:prefix condition (matches modules/github-deploy).
  # Object read/write/delete remains strictly locked to sandboxes/* above.
  statement {
    sid       = "SandboxStateList"
    actions   = ["s3:ListBucket"]
    resources = ["arn:${local.partition}:s3:::${var.terraform_state_bucket}"]
  }

  statement {
    sid = "SandboxStateKms"
    actions = [
      "kms:Decrypt",
      "kms:Encrypt",
      "kms:GenerateDataKey*",
      "kms:DescribeKey",
    ]
    resources = [var.terraform_state_kms_key_arn]
  }

  statement {
    sid = "SandboxDynamoDb"
    actions = [
      "dynamodb:CreateTable",
      "dynamodb:DeleteTable",
      "dynamodb:DescribeTable",
      "dynamodb:DescribeContinuousBackups",
      "dynamodb:DescribeTimeToLive",
      "dynamodb:UpdateContinuousBackups",
      "dynamodb:UpdateTimeToLive",
      "dynamodb:UpdateTable",
      "dynamodb:TagResource",
      "dynamodb:UntagResource",
      "dynamodb:ListTagsOfResource",
    ]
    resources = [
      "arn:${local.partition}:dynamodb:${local.region}:${local.account_id}:table/${local.sandbox_prefix}*",
      "arn:${local.partition}:dynamodb:${local.region}:${local.account_id}:table/${local.sandbox_prefix}*/index/*",
      "arn:${local.partition}:dynamodb:${local.region}:${local.account_id}:table/${local.sandbox_prefix}*/stream/*",
    ]
  }

  statement {
    sid = "SandboxSecretsManager"
    actions = [
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:PutSecretValue",
      "secretsmanager:GetResourcePolicy",
      "secretsmanager:ListSecretVersionIds",
      "secretsmanager:TagResource",
      "secretsmanager:UntagResource",
    ]
    resources = [
      "arn:${local.partition}:secretsmanager:${local.region}:${local.account_id}:secret:${local.sandbox_prefix}*",
    ]
  }

  statement {
    sid = "SandboxSqs"
    actions = [
      "sqs:CreateQueue",
      "sqs:DeleteQueue",
      "sqs:GetQueueAttributes",
      "sqs:GetQueueUrl",
      "sqs:SetQueueAttributes",
      "sqs:TagQueue",
      "sqs:UntagQueue",
      "sqs:ListQueueTags",
    ]
    resources = [
      "arn:${local.partition}:sqs:${local.region}:${local.account_id}:${local.sandbox_prefix}*",
    ]
  }

  statement {
    sid = "SandboxIamBoundedRoles"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePermissionsBoundary",
    ]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/${local.sandbox_prefix}*",
    ]

    condition {
      test     = "ArnEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.sandbox_role_boundary.arn]
    }
  }

  statement {
    sid = "SandboxIamRoles"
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
      "arn:${local.partition}:iam::${local.account_id}:role/${local.sandbox_prefix}*",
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
      values   = [aws_iam_policy.sandbox_role_boundary.arn]
    }
  }

  statement {
    sid = "SandboxIamManagedPolicies"
    actions = [
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
    ]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/${local.sandbox_prefix}*",
    ]

    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values = [
        "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        "arn:${local.partition}:iam::aws:policy/AWSXRayDaemonWriteAccess",
      ]
    }
  }

  statement {
    sid       = "SandboxIamPassRole"
    actions   = ["iam:PassRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/${local.sandbox_prefix}*"]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com", "scheduler.amazonaws.com"]
    }
  }

  statement {
    sid = "SandboxLogGroups"
    actions = [
      "logs:CreateLogGroup",
      "logs:DeleteLogGroup",
      "logs:PutRetentionPolicy",
      "logs:DeleteRetentionPolicy",
      "logs:TagResource",
      "logs:UntagResource",
      "logs:ListTagsForResource",
      "logs:ListTagsLogGroup",
    ]
    resources = [
      "arn:${local.partition}:logs:${local.region}:${local.account_id}:log-group:/aws/lambda/${local.sandbox_prefix}*",
      "arn:${local.partition}:logs:${local.region}:${local.account_id}:log-group:/aws/apigateway/${local.sandbox_prefix}*",
    ]
  }

  statement {
    sid = "SandboxLogDeliveryAndDescribe"
    actions = [
      "logs:DescribeLogGroups",
      "logs:CreateLogDelivery",
      "logs:DeleteLogDelivery",
      "logs:GetLogDelivery",
      "logs:ListLogDeliveries",
      "logs:UpdateLogDelivery",
      "logs:PutResourcePolicy",
      "logs:DescribeResourcePolicies",
    ]
    resources = ["*"]
  }

  statement {
    sid = "SandboxLambdaFunctions"
    actions = [
      "lambda:CreateFunction",
      "lambda:DeleteFunction",
      "lambda:GetFunction",
      "lambda:GetFunctionConfiguration",
      "lambda:GetFunctionCodeSigningConfig",
      "lambda:GetRuntimeManagementConfig",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
      "lambda:ListVersionsByFunction",
      "lambda:AddPermission",
      "lambda:RemovePermission",
      "lambda:GetPolicy",
      "lambda:PutFunctionEventInvokeConfig",
      "lambda:UpdateFunctionEventInvokeConfig",
      "lambda:DeleteFunctionEventInvokeConfig",
      "lambda:GetFunctionEventInvokeConfig",
      "lambda:InvokeFunction",
      "lambda:TagResource",
      "lambda:UntagResource",
      "lambda:ListTags",
    ]
    resources = [
      "arn:${local.partition}:lambda:${local.region}:${local.account_id}:function:${local.sandbox_prefix}*",
    ]
  }

  statement {
    sid = "SandboxLambdaEventSourceMappings"
    actions = [
      "lambda:CreateEventSourceMapping",
      "lambda:DeleteEventSourceMapping",
      "lambda:GetEventSourceMapping",
      "lambda:UpdateEventSourceMapping",
      "lambda:ListEventSourceMappings",
    ]
    resources = ["*"]
  }

  # AWS provider v6 applies provider default_tags to event source mappings.
  statement {
    sid = "SandboxLambdaEventSourceMappingTags"
    actions = [
      "lambda:ListTags",
      "lambda:TagResource",
      "lambda:UntagResource",
    ]
    resources = [
      "arn:${local.partition}:lambda:${local.region}:${local.account_id}:event-source-mapping:*",
    ]
  }

  statement {
    sid = "SandboxApiGatewayV2"
    actions = [
      "apigateway:GET",
      "apigateway:POST",
      "apigateway:PUT",
      "apigateway:PATCH",
      "apigateway:DELETE",
    ]
    resources = [
      "arn:${local.partition}:apigateway:${local.region}::/*",
    ]
  }

  statement {
    sid = "SandboxCognito"
    actions = [
      "cognito-idp:CreateUserPool",
      "cognito-idp:DeleteUserPool",
      "cognito-idp:DescribeUserPool",
      "cognito-idp:ListUserPools",
      "cognito-idp:UpdateUserPool",
      "cognito-idp:GetUserPoolMfaConfig",
      "cognito-idp:SetUserPoolMfaConfig",
      "cognito-idp:TagResource",
      "cognito-idp:UntagResource",
      "cognito-idp:ListTagsForResource",
      "cognito-idp:CreateUserPoolDomain",
      "cognito-idp:DeleteUserPoolDomain",
      "cognito-idp:DescribeUserPoolDomain",
      "cognito-idp:UpdateUserPoolDomain",
      "cognito-idp:CreateUserPoolClient",
      "cognito-idp:DeleteUserPoolClient",
      "cognito-idp:DescribeUserPoolClient",
      "cognito-idp:UpdateUserPoolClient",
      "cognito-idp:CreateManagedLoginBranding",
      "cognito-idp:DeleteManagedLoginBranding",
      "cognito-idp:DescribeManagedLoginBranding",
      "cognito-idp:DescribeManagedLoginBrandingByClient",
      "cognito-idp:UpdateManagedLoginBranding",
      "cognito-idp:CreateGroup",
      "cognito-idp:DeleteGroup",
      "cognito-idp:GetGroup",
      "cognito-idp:UpdateGroup",
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminSetUserPassword",
      "cognito-idp:AdminInitiateAuth",
      "cognito-idp:AdminDeleteUser",
    ]
    resources = ["*"]
  }

  statement {
    sid = "SandboxAppSyncEvents"
    actions = [
      "appsync:CreateApi",
      "appsync:DeleteApi",
      "appsync:GetApi",
      "appsync:UpdateApi",
      "appsync:CreateChannelNamespace",
      "appsync:DeleteChannelNamespace",
      "appsync:GetChannelNamespace",
      "appsync:ListChannelNamespaces",
      "appsync:UpdateChannelNamespace",
      "appsync:TagResource",
      "appsync:UntagResource",
      "appsync:ListTagsForResource",
    ]
    resources = [
      "arn:${local.partition}:appsync:${local.region}:${local.account_id}:*",
    ]
  }

  statement {
    sid       = "SandboxAppSyncListApis"
    actions   = ["appsync:ListApis"]
    resources = ["*"]
  }

  statement {
    sid = "SandboxScheduler"
    actions = [
      "scheduler:CreateSchedule",
      "scheduler:DeleteSchedule",
      "scheduler:GetSchedule",
      "scheduler:UpdateSchedule",
      "scheduler:TagResource",
      "scheduler:UntagResource",
      "scheduler:ListTagsForResource",
    ]
    resources = [
      "arn:${local.partition}:scheduler:${local.region}:${local.account_id}:schedule/default/${local.sandbox_prefix}*",
    ]
  }

  statement {
    sid       = "SandboxSchedulerDefaultGroup"
    actions   = ["scheduler:GetScheduleGroup"]
    resources = ["arn:${local.partition}:scheduler:${local.region}:${local.account_id}:schedule-group/default"]
  }
}

resource "aws_iam_role_policy" "sandbox_ci" {
  name   = "sandbox-ci"
  role   = aws_iam_role.sandbox_ci.id
  policy = data.aws_iam_policy_document.sandbox_ci.json
}
