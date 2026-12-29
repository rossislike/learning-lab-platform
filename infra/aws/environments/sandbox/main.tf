# Disposable branch-linked AWS serverless control-plane sandbox.
# Provisions only `modules/control-plane` (API Gateway, 4 Lambdas, DynamoDB,
# Cognito, AppSync Events, EventBridge Scheduler, Secrets Manager) with no EKS,
# VPC, NAT, or Route 53 cost. Each branch uses an isolated S3 state key under
# `learning-lab-platform/sandboxes/<slug>/terraform.tfstate`.

data "aws_caller_identity" "current" {}

locals {
  app_url         = coalesce(var.app_url, "https://${var.sandbox_name}.sandbox.local")
  safe_branch_tag = substr(replace(var.branch_name, "/[^A-Za-z0-9_.:/=+@ -]/", "-"), 0, 128)
  common_tags = {
    Environment = "sandbox"
    Sandbox     = var.sandbox_name
    Branch      = local.safe_branch_tag
    ManagedBy   = "terraform"
    Project     = "learning-lab-platform"
    Root        = "environments/sandbox"
  }
}

check "expected_account" {
  assert {
    condition     = data.aws_caller_identity.current.account_id == var.expected_aws_account_id
    error_message = "The active AWS account does not match expected_aws_account_id."
  }
}

module "control_plane" {
  source = "../../modules/control-plane"

  name                          = var.sandbox_name
  environment                   = "dev"
  aws_region                    = var.aws_region
  app_url                       = local.app_url
  additional_callback_urls      = var.additional_callback_urls
  additional_logout_urls        = var.additional_logout_urls
  additional_cors_origins       = var.additional_cors_origins
  max_active_sessions           = var.max_active_sessions
  log_retention_days            = var.log_retention_days
  enable_point_in_time_recovery = false
  enable_deletion_protection    = false
  enable_admin_auth_flow        = var.enable_admin_auth_flow
  role_permissions_boundary_arn = var.role_permissions_boundary_arn
}
