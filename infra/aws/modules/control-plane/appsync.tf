# AWS AppSync Events API (managed WebSocket pub/sub) fed by the DynamoDB Streams
# CDC outbox Lambda. Publishing is IAM-only; subscribing is Cognito-authenticated.

locals {
  appsync_handler_source = var.appsync_channel_handler_path != "" ? file(var.appsync_channel_handler_path) : file("${path.module}/../../../../control-plane/adapters/events/appsyncChannelHandler.js")
}

resource "aws_appsync_api" "events" {
  name = "${var.name}-events"

  event_config {
    auth_provider {
      auth_type = "AMAZON_COGNITO_USER_POOLS"
      cognito_config {
        user_pool_id = aws_cognito_user_pool.learners.id
        aws_region   = var.aws_region
      }
    }

    auth_provider {
      auth_type = "AWS_IAM"
    }

    connection_auth_mode {
      auth_type = "AMAZON_COGNITO_USER_POOLS"
    }

    connection_auth_mode {
      auth_type = "AWS_IAM"
    }

    default_publish_auth_mode {
      auth_type = "AWS_IAM"
    }

    default_subscribe_auth_mode {
      auth_type = "AMAZON_COGNITO_USER_POOLS"
    }
  }
}

resource "aws_appsync_channel_namespace" "default" {
  api_id        = aws_appsync_api.events.api_id
  name          = "default"
  code_handlers = local.appsync_handler_source

  publish_auth_mode {
    auth_type = "AWS_IAM"
  }

  subscribe_auth_mode {
    auth_type = "AMAZON_COGNITO_USER_POOLS"
  }
}
