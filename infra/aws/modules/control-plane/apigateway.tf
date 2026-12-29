# Amazon API Gateway HTTP API v2 fronting the control-plane API Lambda.

resource "aws_cloudwatch_log_group" "api_gateway" {
  name              = "/aws/apigateway/${var.name}-control-plane"
  retention_in_days = var.log_retention_days
}

resource "aws_apigatewayv2_api" "control_plane" {
  name          = "${var.name}-control-plane"
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = local.cors_origins
    allow_methods = ["GET", "POST", "OPTIONS"]
    allow_headers = ["authorization", "content-type", "x-id-token"]
    max_age       = 3600
  }
}

resource "aws_apigatewayv2_integration" "api_lambda" {
  api_id                 = aws_apigatewayv2_api.control_plane.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.control_plane["api"].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 15000
}

resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.control_plane.id
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  name             = "${var.name}-cognito"

  jwt_configuration {
    audience = [aws_cognito_user_pool_client.spa.id]
    issuer   = "https://${aws_cognito_user_pool.learners.endpoint}"
  }
}

locals {
  api_routes = {
    health = {
      route_key          = "GET /health"
      authorization_type = "NONE"
      authorizer_id      = null
    }
    acl_query = {
      route_key          = "POST /api/query"
      authorization_type = "NONE"
      authorizer_id      = null
    }
    acl_mutation = {
      route_key          = "POST /api/mutation"
      authorization_type = "NONE"
      authorizer_id      = null
    }
    v1_query = {
      route_key          = "POST /api/v1/query"
      authorization_type = "JWT"
      authorizer_id      = aws_apigatewayv2_authorizer.cognito.id
    }
    v1_mutation = {
      route_key          = "POST /api/v1/mutation"
      authorization_type = "JWT"
      authorizer_id      = aws_apigatewayv2_authorizer.cognito.id
    }
    iam_query = {
      route_key          = "POST /api/iam/query"
      authorization_type = "AWS_IAM"
      authorizer_id      = null
    }
    iam_mutation = {
      route_key          = "POST /api/iam/mutation"
      authorization_type = "AWS_IAM"
      authorizer_id      = null
    }
  }
  jwt_authorization_scopes = var.enable_admin_auth_flow ? [
    "openid",
    "aws.cognito.signin.user.admin",
  ] : ["openid"]
}

resource "aws_apigatewayv2_route" "routes" {
  for_each = local.api_routes

  api_id             = aws_apigatewayv2_api.control_plane.id
  route_key          = each.value.route_key
  target             = "integrations/${aws_apigatewayv2_integration.api_lambda.id}"
  authorization_type = each.value.authorization_type
  authorizer_id      = each.value.authorizer_id
  # Only access tokens carry scopes; without one an ID token would pass as well.
  authorization_scopes = each.value.authorization_type == "JWT" ? local.jwt_authorization_scopes : null
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.control_plane.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 100
    throttling_rate_limit  = 50
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api_gateway.arn
    format = jsonencode({
      requestId      = "$context.requestId"
      ip             = "$context.identity.sourceIp"
      method         = "$context.httpMethod"
      path           = "$context.path"
      status         = "$context.status"
      responseLength = "$context.responseLength"
      latencyMs      = "$context.responseLatency"
    })
  }
}

resource "aws_lambda_permission" "api_gateway" {
  statement_id  = "AllowExecutionFromApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.control_plane["api"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.control_plane.execution_arn}/*/*"
}
