# Native Terraform unit tests (Terraform 1.7+ mock providers, zero AWS cost).

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "442359104502"
      arn        = "arn:aws:iam::442359104502:root"
      user_id    = "442359104502"
    }
  }

  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  mock_resource "aws_appsync_api" {
    defaults = {
      api_id  = "mock-appsync-api-id"
      api_arn = "arn:aws:appsync:us-east-2:442359104502:apis/mock-appsync-api-id"
      dns = {
        HTTP     = "mock.appsync-api.us-east-2.amazonaws.com"
        REALTIME = "mock.appsync-realtime-api.us-east-2.amazonaws.com"
      }
    }
  }

  mock_resource "aws_cognito_user_pool" {
    defaults = {
      id       = "us-east-2_MockPool1"
      arn      = "arn:aws:cognito-idp:us-east-2:442359104502:userpool/us-east-2_MockPool1"
      endpoint = "cognito-idp.us-east-2.amazonaws.com/us-east-2_MockPool1"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::442359104502:role/mock-role"
    }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:us-east-2:442359104502:log-group:/aws/mock"
    }
  }

  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:us-east-2:442359104502:mock-dlq"
    }
  }

  mock_resource "aws_dynamodb_table" {
    defaults = {
      arn        = "arn:aws:dynamodb:us-east-2:442359104502:table/learning-lab-dev-control-plane"
      stream_arn = "arn:aws:dynamodb:us-east-2:442359104502:table/learning-lab-dev-control-plane/stream/2026-01-01T00:00:00.000"
    }
  }

  mock_resource "aws_lambda_function" {
    defaults = {
      arn        = "arn:aws:lambda:us-east-2:442359104502:function:mock-fn"
      invoke_arn = "arn:aws:apigateway:us-east-2:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-2:442359104502:function:mock-fn/invocations"
    }
  }

  mock_resource "aws_apigatewayv2_api" {
    defaults = {
      api_endpoint  = "https://mockapi.execute-api.us-east-2.amazonaws.com"
      execution_arn = "arn:aws:execute-api:us-east-2:442359104502:mockapi"
    }
  }

  mock_resource "aws_secretsmanager_secret" {
    defaults = {
      arn = "arn:aws:secretsmanager:us-east-2:442359104502:secret:learning-lab-dev/runner-shared-secret-abcdef"
    }
  }
}

run "creates_serverless_control_plane_with_expected_settings" {
  command = apply

  variables {
    name       = "learning-lab-dev"
    aws_region = "us-east-2"
    app_url    = "https://app.dev.example.com"
  }

  assert {
    condition     = aws_dynamodb_table.control_plane.billing_mode == "PAY_PER_REQUEST"
    error_message = "DynamoDB table must use on-demand PAY_PER_REQUEST billing."
  }

  assert {
    condition     = aws_dynamodb_table.control_plane.stream_enabled == true && aws_dynamodb_table.control_plane.stream_view_type == "NEW_AND_OLD_IMAGES"
    error_message = "DynamoDB stream must be enabled with NEW_AND_OLD_IMAGES for CDC outbox."
  }

  assert {
    condition     = length(aws_dynamodb_table.control_plane.global_secondary_index) == 3
    error_message = "DynamoDB single table must define exactly 3 overloaded GSIs (GSI1..GSI3)."
  }

  assert {
    condition     = aws_cognito_user_pool.learners.user_pool_tier == "ESSENTIALS"
    error_message = "Cognito User Pool must use ESSENTIALS tier."
  }

  assert {
    condition     = aws_cognito_user_pool_client.spa.generate_secret == false && aws_cognito_user_pool_client.spa.access_token_validity == 5
    error_message = "Cognito SPA client must be public (PKCE, no secret) with 5-minute access token validity."
  }

  assert {
    condition = (
      aws_cognito_managed_login_branding.spa.use_cognito_provided_values == true &&
      aws_cognito_managed_login_branding.spa.client_id == aws_cognito_user_pool_client.spa.id &&
      aws_cognito_managed_login_branding.spa.user_pool_id == aws_cognito_user_pool.learners.id
    )
    error_message = "Managed Login v2 needs a branding style for the SPA client."
  }

  assert {
    condition     = contains(aws_cognito_user_pool.learners.user_attribute_update_settings[0].attributes_require_verification_before_update, "email")
    error_message = "A changed email must be verified before it takes effect."
  }

  assert {
    condition     = tolist(aws_cognito_user_pool_client.spa.explicit_auth_flows) == tolist(["ALLOW_REFRESH_TOKEN_AUTH"])
    error_message = "The SPA client must not allow password flows outside Managed Login."
  }

  assert {
    condition = alltrue([
      for key, route in aws_apigatewayv2_route.routes :
      route.authorization_type == "JWT" ? tolist(route.authorization_scopes) == tolist(["openid"]) : route.authorization_scopes == null
    ])
    error_message = "JWT routes must require the openid scope (access tokens only)."
  }

  assert {
    condition     = aws_lambda_function.control_plane["api"].environment[0].variables["ALLOWED_RUNNER_IAM_ARNS"] == ""
    error_message = "Without configured runner roles the IAM runner routes must refuse everybody."
  }

  assert {
    condition     = aws_lambda_function_event_invoke_config.sweep.destination_config[0].on_failure[0].destination == aws_sqs_queue.sweep_dlq.arn
    error_message = "Failed sweep invocations must land in the sweep DLQ."
  }

  assert {
    condition = (
      length(aws_lambda_event_source_mapping.dynamodb_stream.filter_criteria[0].filter) == 2 &&
      alltrue([
        for filter in aws_lambda_event_source_mapping.dynamodb_stream.filter_criteria[0].filter :
        toset(try(
          jsondecode(filter.pattern).dynamodb.NewImage.Type.S,
          jsondecode(filter.pattern).dynamodb.OldImage.Type.S,
        )) == toset(["Session", "SessionStep", "RunnerHeartbeat", "Lab", "Area"])
      ])
    )
    error_message = "The stream must only invoke the publisher for item types it publishes."
  }

  assert {
    condition     = length(aws_lambda_function.control_plane) == 4
    error_message = "Control plane must provision all 4 Lambda functions (api, sweep, streamPublisher, admin)."
  }

  assert {
    condition     = aws_lambda_function.control_plane["api"].environment[0].variables["ALLOW_UNAUTHENTICATED_LOCAL_MODE"] == "false"
    error_message = "Hosted API Lambda must never allow unauthenticated local mode."
  }

  assert {
    condition     = aws_scheduler_schedule.session_sweep.schedule_expression == "rate(5 minutes)"
    error_message = "Sweep scheduler must run every 5 minutes."
  }

  assert {
    condition = (
      alltrue([for role in aws_iam_role.lambda : role.permissions_boundary == null]) &&
      aws_iam_role.scheduler.permissions_boundary == null
    )
    error_message = "IAM execution roles must not have a permissions boundary attached unless role_permissions_boundary_arn is set."
  }
}

run "rejects_wildcard_runner_principals" {
  command = plan

  variables {
    name                    = "learning-lab-dev"
    app_url                 = "https://app.dev.example.com"
    allowed_runner_iam_arns = ["arn:aws:iam::442359104502:role/*"]
  }

  expect_failures = [
    var.allowed_runner_iam_arns,
  ]
}

run "rejects_http_app_url" {
  command = plan

  variables {
    name    = "learning-lab-dev"
    app_url = "http://app.dev.example.com"
  }

  expect_failures = [
    var.app_url,
  ]
}

run "rejects_non_dev_environment" {
  command = plan

  variables {
    name        = "learning-lab-dev"
    environment = "local"
    app_url     = "https://app.dev.example.com"
  }

  expect_failures = [
    var.environment,
  ]
}

run "enables_admin_auth_flow_when_opted_in_for_sandbox_tests" {
  command = apply

  variables {
    name                          = "llp-sbx-test-123456"
    aws_region                    = "us-east-2"
    app_url                       = "https://llp-sbx-test-123456.sandbox.local"
    enable_admin_auth_flow        = true
    role_permissions_boundary_arn = "arn:aws:iam::442359104502:policy/learning-lab-sandbox-ci-role-boundary"
  }

  assert {
    condition     = toset(aws_cognito_user_pool_client.spa.explicit_auth_flows) == toset(["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_ADMIN_USER_PASSWORD_AUTH"])
    error_message = "Opting into enable_admin_auth_flow must enable ALLOW_ADMIN_USER_PASSWORD_AUTH alongside refresh tokens."
  }

  assert {
    condition = alltrue([
      for key, route in aws_apigatewayv2_route.routes :
      route.authorization_type == "JWT" ? toset(route.authorization_scopes) == toset(["openid", "aws.cognito.signin.user.admin"]) : route.authorization_scopes == null
    ])
    error_message = "JWT routes must accept both openid and aws.cognito.signin.user.admin scopes when enable_admin_auth_flow is true."
  }

  assert {
    condition = (
      alltrue([for role in aws_iam_role.lambda : role.permissions_boundary == var.role_permissions_boundary_arn]) &&
      aws_iam_role.scheduler.permissions_boundary == var.role_permissions_boundary_arn
    )
    error_message = "role_permissions_boundary_arn must be attached to every Lambda role and the Scheduler role."
  }
}

run "rejects_invalid_role_permissions_boundary_arn" {
  command = plan

  variables {
    name                          = "llp-sbx-test-123456"
    app_url                       = "https://llp-sbx-test-123456.sandbox.local"
    role_permissions_boundary_arn = "arn:aws:iam::442359104502:policy/*"
  }

  expect_failures = [
    var.role_permissions_boundary_arn,
  ]
}

run "rejects_out_of_range_max_active_sessions" {
  command = plan

  variables {
    name                = "learning-lab-dev"
    app_url             = "https://app.dev.example.com"
    max_active_sessions = 0
  }

  expect_failures = [
    var.max_active_sessions,
  ]
}
