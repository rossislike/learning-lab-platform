# Amazon Cognito User Pool (Essentials tier) with Managed Login and PKCE SPA client.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  cognito_domain_prefix = coalesce(
    var.cognito_domain_prefix,
    "${var.name}-${data.aws_caller_identity.current.account_id}"
  )
  callback_urls = distinct(concat(["${var.app_url}/auth/callback"], var.additional_callback_urls))
  logout_urls   = distinct(concat([var.app_url], var.additional_logout_urls))
  cors_origins  = distinct(concat([var.app_url], var.additional_cors_origins))
}

resource "aws_cognito_user_pool" "learners" {
  name                     = "${var.name}-learners"
  user_pool_tier           = "ESSENTIALS"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  deletion_protection      = var.enable_deletion_protection ? "ACTIVE" : "INACTIVE"

  password_policy {
    minimum_length                   = 12
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = false
    temporary_password_validity_days = 7
  }

  # Operators are granted by email: a changed address counts only once verified.
  user_attribute_update_settings {
    attributes_require_verification_before_update = ["email"]
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  schema {
    name                = "email"
    attribute_data_type = "String"
    required            = true
    mutable             = true
  }
}

resource "aws_cognito_user_pool_domain" "learners" {
  domain                = local.cognito_domain_prefix
  user_pool_id          = aws_cognito_user_pool.learners.id
  managed_login_version = 2
}

resource "aws_cognito_user_pool_client" "spa" {
  name                                 = "${var.name}-spa"
  user_pool_id                         = aws_cognito_user_pool.learners.id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = local.callback_urls
  logout_urls                          = local.logout_urls
  prevent_user_existence_errors        = "ENABLED"
  enable_token_revocation              = true

  # Short access token lifetime bounds offline JWT validity after logout (ADR 0008).
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  access_token_validity  = 5
  id_token_validity      = 15
  refresh_token_validity = 7

  # Learners sign in through Managed Login (authorization code + PKCE).
  # Sandboxes opt into ALLOW_ADMIN_USER_PASSWORD_AUTH (IAM-gated) for CI integration tests.
  explicit_auth_flows = var.enable_admin_auth_flow ? [
    "ALLOW_REFRESH_TOKEN_AUTH",
    "ALLOW_ADMIN_USER_PASSWORD_AUTH",
  ] : ["ALLOW_REFRESH_TOKEN_AUTH"]
}

# Managed Login (version 2) serves no sign-in page for a client without a style.
resource "aws_cognito_managed_login_branding" "spa" {
  user_pool_id                = aws_cognito_user_pool.learners.id
  client_id                   = aws_cognito_user_pool_client.spa.id
  use_cognito_provided_values = true
}

resource "aws_cognito_user_group" "operators" {
  name         = "operators"
  user_pool_id = aws_cognito_user_pool.learners.id
  description  = "Operators allowed to subscribe to the AppSync Events all-sessions channel."
}
