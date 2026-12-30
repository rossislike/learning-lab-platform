variable "aws_region" {
  description = "AWS region for the branch sandbox control plane."
  type        = string
  default     = "us-east-2"
}

variable "expected_aws_account_id" {
  description = "Twelve-digit AWS account ID this sandbox may deploy to."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_aws_account_id))
    error_message = "expected_aws_account_id must be a twelve-digit AWS account ID."
  }
}

variable "sandbox_name" {
  description = "Branch-derived resource prefix (llp-sbx-<slug>, max 28 chars so IAM role names stay within 64 chars, and without Cognito reserved words)."
  type        = string

  validation {
    condition = (
      can(regex("^llp-sbx-[a-z0-9][a-z0-9-]{1,19}$", var.sandbox_name)) &&
      !endswith(var.sandbox_name, "-") &&
      !can(regex("(?i)(aws|amazon|cognito)", var.sandbox_name))
    )
    error_message = "sandbox_name must match ^llp-sbx-[a-z0-9][a-z0-9-]{1,19}$, not end with '-', and not contain aws, amazon, or cognito."
  }
}

variable "branch_name" {
  description = "Git branch name linked to this sandbox (recorded in AWS tags)."
  type        = string
  default     = "manual"
}

variable "app_url" {
  description = "Optional HTTPS origin for Cognito callback/logout and API Gateway CORS (defaults to https://<sandbox_name>.sandbox.local)."
  type        = string
  default     = null

  validation {
    condition     = var.app_url == null || can(regex("^https://[a-z0-9.-]+$", var.app_url))
    error_message = "app_url must be null or an https:// origin without trailing slash."
  }
}

variable "additional_callback_urls" {
  description = "Optional extra OAuth callback URLs (local TLS proxy in front of kind gateway at :8443 and direct Vite at :5174)."
  type        = list(string)
  default     = ["https://app.lab.localhost:8443/auth/callback", "http://localhost:5174/auth/callback"]
}

variable "additional_logout_urls" {
  description = "Optional extra OAuth logout URLs."
  type        = list(string)
  default     = ["https://app.lab.localhost:8443", "http://localhost:5174"]
}

variable "additional_cors_origins" {
  description = "Optional extra browser origins allowed by API Gateway CORS."
  type        = list(string)
  default     = ["https://app.lab.localhost:8443", "http://localhost:5174"]
}

variable "max_active_sessions" {
  description = "Global concurrent active session cap enforced atomically in DynamoDB."
  type        = number
  default     = 5
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention in days for disposable sandbox logs."
  type        = number
  default     = 7
}

variable "enable_admin_auth_flow" {
  description = "Enable IAM-gated AdminInitiateAuth on the sandbox Cognito SPA client for automated integration tests."
  type        = bool
  default     = true
}

variable "role_permissions_boundary_arn" {
  description = "Optional IAM permissions boundary ARN attached to sandbox Lambda and Scheduler roles (required when deploying via bootstrap/sandbox-ci)."
  type        = string
  default     = null

  validation {
    condition     = var.role_permissions_boundary_arn == null || can(regex("^arn:[a-z-]+:iam::[0-9]{12}:policy/[A-Za-z0-9+=,.@_/-]+$", var.role_permissions_boundary_arn))
    error_message = "role_permissions_boundary_arn must be null or a valid IAM policy ARN without wildcards."
  }
}
