# Control-plane Lambdas (`api`, `sweep`, `stream_publisher`, `admin`),
# least-privilege IAM roles, CloudWatch log groups, SQS DLQs, and the
# Secrets Manager shell for RUNNER_SHARED_SECRET (value never stored in state).

locals {
  bootstrap_zip = "${path.module}/assets/bootstrap.zip"
  dynamodb_arns = [
    aws_dynamodb_table.control_plane.arn,
    "${aws_dynamodb_table.control_plane.arn}/index/GSI1",
    "${aws_dynamodb_table.control_plane.arn}/index/GSI2",
    "${aws_dynamodb_table.control_plane.arn}/index/GSI3",
  ]
  lambda_definitions = {
    api = {
      name        = "${var.name}-control-plane-api"
      memory_size = 512
      timeout     = 15
    }
    sweep = {
      name        = "${var.name}-control-plane-sweep"
      memory_size = 256
      timeout     = 30
    }
    streamPublisher = {
      name        = "${var.name}-control-plane-stream-publisher"
      memory_size = 256
      timeout     = 15
    }
    admin = {
      name        = "${var.name}-control-plane-admin"
      memory_size = 512
      timeout     = 60
    }
  }
}

# Secret container only: deploy-dev.mjs writes RUNNER_SHARED_SECRET via
# `aws secretsmanager put-secret-value` so plaintext never enters Terraform state.
resource "aws_secretsmanager_secret" "runner_shared_secret" {
  name                    = "${var.name}/runner-shared-secret"
  description             = "Shared secret for platform runners (dispatcher, gateway) calling the control plane."
  recovery_window_in_days = var.enable_deletion_protection ? 30 : 0
}

resource "aws_sqs_queue" "stream_dlq" {
  name                      = "${var.name}-stream-publisher-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "sweep_dlq" {
  name                      = "${var.name}-sweep-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda" {
  for_each = local.lambda_definitions

  name                 = "${each.value.name}-role"
  assume_role_policy   = data.aws_iam_policy_document.lambda_assume.json
  permissions_boundary = var.role_permissions_boundary_arn
}

resource "aws_iam_role_policy_attachment" "lambda_basic" {
  for_each = local.lambda_definitions

  role       = aws_iam_role.lambda[each.key].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "lambda_xray" {
  for_each = local.lambda_definitions

  role       = aws_iam_role.lambda[each.key].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AWSXRayDaemonWriteAccess"
}

data "aws_iam_policy_document" "dynamodb_rw" {
  statement {
    sid = "ControlPlaneTableAccess"
    actions = [
      "dynamodb:ConditionCheckItem",
      "dynamodb:DeleteItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:UpdateItem",
    ]
    resources = local.dynamodb_arns
  }
}

data "aws_iam_policy_document" "api_extra" {
  source_policy_documents = [data.aws_iam_policy_document.dynamodb_rw.json]

  statement {
    sid       = "ReadRunnerSharedSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.runner_shared_secret.arn]
  }
}

resource "aws_iam_role_policy" "api" {
  name   = "api-permissions"
  role   = aws_iam_role.lambda["api"].id
  policy = data.aws_iam_policy_document.api_extra.json
}

data "aws_iam_policy_document" "sweep" {
  source_policy_documents = [data.aws_iam_policy_document.dynamodb_rw.json]

  statement {
    sid       = "SendFailedSweepsToDlq"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.sweep_dlq.arn]
  }
}

resource "aws_iam_role_policy" "sweep" {
  name   = "sweep-permissions"
  role   = aws_iam_role.lambda["sweep"].id
  policy = data.aws_iam_policy_document.sweep.json
}

resource "aws_iam_role_policy" "admin" {
  name   = "admin-permissions"
  role   = aws_iam_role.lambda["admin"].id
  policy = data.aws_iam_policy_document.dynamodb_rw.json
}

data "aws_iam_policy_document" "stream_publisher" {
  statement {
    sid = "ReadControlPlaneStream"
    actions = [
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams",
    ]
    resources = [aws_dynamodb_table.control_plane.stream_arn]
  }

  statement {
    sid       = "PublishAppSyncEvents"
    actions   = ["appsync:EventPublish"]
    resources = ["${aws_appsync_api.events.api_arn}/*"]
  }

  statement {
    sid       = "SendToDlq"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.stream_dlq.arn]
  }
}

resource "aws_iam_role_policy" "stream_publisher" {
  name   = "stream-publisher-permissions"
  role   = aws_iam_role.lambda["streamPublisher"].id
  policy = data.aws_iam_policy_document.stream_publisher.json
}

resource "aws_cloudwatch_log_group" "lambda" {
  for_each = local.lambda_definitions

  name              = "/aws/lambda/${each.value.name}"
  retention_in_days = var.log_retention_days
}

locals {
  lambda_environments = {
    api = {
      TABLE_NAME                       = aws_dynamodb_table.control_plane.name
      HOSTED_ENVIRONMENT               = var.environment
      ALLOW_UNAUTHENTICATED_LOCAL_MODE = "false"
      MAX_ACTIVE_SESSIONS              = tostring(var.max_active_sessions)
      COGNITO_USER_POOL_ID             = aws_cognito_user_pool.learners.id
      COGNITO_CLIENT_ID                = aws_cognito_user_pool_client.spa.id
      RUNNER_SECRET_ARN                = aws_secretsmanager_secret.runner_shared_secret.arn
      ALLOWED_ORIGINS                  = join(",", local.cors_origins)
      ALLOWED_RUNNER_IAM_ARNS          = join(",", var.allowed_runner_iam_arns)
    }
    sweep = {
      TABLE_NAME         = aws_dynamodb_table.control_plane.name
      HOSTED_ENVIRONMENT = var.environment
    }
    streamPublisher = {
      APPSYNC_EVENTS_HTTP_DOMAIN = aws_appsync_api.events.dns["HTTP"]
    }
    admin = {
      TABLE_NAME         = aws_dynamodb_table.control_plane.name
      HOSTED_ENVIRONMENT = var.environment
    }
  }
}

resource "aws_lambda_function" "control_plane" {
  for_each = local.lambda_definitions

  function_name = each.value.name
  role          = aws_iam_role.lambda[each.key].arn
  runtime       = "nodejs22.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  filename      = local.bootstrap_zip
  memory_size   = each.value.memory_size
  timeout       = each.value.timeout

  environment {
    variables = local.lambda_environments[each.key]
  }

  tracing_config {
    mode = "Active"
  }

  depends_on = [
    aws_cloudwatch_log_group.lambda,
    aws_iam_role_policy_attachment.lambda_basic,
  ]

  lifecycle {
    # Code deployments run through `npm run deploy:dev -- control-plane` (aws lambda update-function-code).
    ignore_changes = [filename, source_code_hash]
  }
}

# The scheduler invokes the sweep asynchronously, so its own DLQ only sees
# invocations that Lambda did not accept; failures inside the function land here.
# A late retry is pointless: the next sweep runs after five minutes.
resource "aws_lambda_function_event_invoke_config" "sweep" {
  function_name                = aws_lambda_function.control_plane["sweep"].function_name
  maximum_event_age_in_seconds = 300
  maximum_retry_attempts       = 1

  destination_config {
    on_failure {
      destination = aws_sqs_queue.sweep_dlq.arn
    }
  }

  depends_on = [aws_iam_role_policy.sweep]
}

locals {
  # The items streamPublisher turns into events (control-plane/adapters/events/streamPublisher.ts).
  published_item_types = ["Session", "SessionStep", "RunnerHeartbeat", "Lab", "Area"]
}

resource "aws_lambda_event_source_mapping" "dynamodb_stream" {
  event_source_arn                   = aws_dynamodb_table.control_plane.stream_arn
  function_name                      = aws_lambda_function.control_plane["streamPublisher"].arn
  starting_position                  = "LATEST"
  batch_size                         = 25
  maximum_batching_window_in_seconds = 1
  maximum_retry_attempts             = 3
  bisect_batch_on_function_error     = true
  function_response_types            = ["ReportBatchItemFailures"]

  # Leases, grants, progress and audit events change often and publish nothing.
  filter_criteria {
    filter {
      pattern = jsonencode({
        dynamodb = { NewImage = { Type = { S = local.published_item_types } } }
      })
    }
    filter {
      pattern = jsonencode({
        eventName = ["REMOVE"]
        dynamodb  = { OldImage = { Type = { S = local.published_item_types } } }
      })
    }
  }

  destination_config {
    on_failure {
      destination_arn = aws_sqs_queue.stream_dlq.arn
    }
  }

  depends_on = [aws_iam_role_policy.stream_publisher]
}
