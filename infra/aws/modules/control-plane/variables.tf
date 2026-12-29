variable "name" {
  description = "Resource name prefix for the control-plane stack (e.g. learning-lab-dev)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,40}$", var.name))
    error_message = "name must be 3-41 lowercase alphanumeric characters or hyphens starting with a letter."
  }
}

variable "environment" {
  description = "Hosted environment identifier passed to control-plane Lambdas (must be dev)."
  type        = string
  default     = "dev"

  validation {
    condition     = contains(["dev"], var.environment)
    error_message = "environment must be dev (local runs outside AWS)."
  }
}

variable "aws_region" {
  description = "AWS region where the control plane is deployed."
  type        = string
  default     = "us-east-2"
}

variable "app_url" {
  description = "Canonical HTTPS origin of the frontend SPA (e.g. https://app.dev.example.com)."
  type        = string

  validation {
    condition     = can(regex("^https://[a-z0-9.-]+$", var.app_url))
    error_message = "app_url must be an https:// origin without trailing slash."
  }
}

variable "additional_callback_urls" {
  description = "Optional extra OAuth callback URLs (e.g. http://localhost:5174/auth/callback for local Cognito testing)."
  type        = list(string)
  default     = []
}

variable "additional_logout_urls" {
  description = "Optional extra OAuth logout URLs."
  type        = list(string)
  default     = []
}

variable "additional_cors_origins" {
  description = "Optional extra browser origins allowed by API Gateway CORS."
  type        = list(string)
  default     = []
}

variable "cognito_domain_prefix" {
  description = "Optional Cognito Hosted/Managed Login domain prefix (defaults to <name>-<account-id>)."
  type        = string
  default     = null

  validation {
    condition     = var.cognito_domain_prefix == null || can(regex("^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$", var.cognito_domain_prefix))
    error_message = "cognito_domain_prefix must be 3-63 lowercase letters, digits, or hyphens."
  }
}

variable "max_active_sessions" {
  description = "Global concurrent active session cap enforced atomically in DynamoDB."
  type        = number
  default     = 5

  validation {
    condition     = var.max_active_sessions >= 1 && var.max_active_sessions <= 1000 && floor(var.max_active_sessions) == var.max_active_sessions
    error_message = "max_active_sessions must be an integer between 1 and 1000."
  }
}

variable "allowed_runner_iam_arns" {
  description = "IAM role ARNs that may call the AWS_IAM runner routes (/api/iam/*). Empty: those routes refuse everybody."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.allowed_runner_iam_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", arn))])
    error_message = "allowed_runner_iam_arns must be IAM role ARNs without wildcards."
  }
}

variable "enable_point_in_time_recovery" {
  description = "Enable DynamoDB point-in-time recovery (recommended for non-disposable environments)."
  type        = bool
  default     = false
}

variable "enable_deletion_protection" {
  description = "Enable deletion protection on DynamoDB and Cognito (off for disposable dev)."
  type        = bool
  default     = false
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention in days for Lambda and API Gateway access logs."
  type        = number
  default     = 14

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90], var.log_retention_days)
    error_message = "log_retention_days must be a valid CloudWatch Logs retention period."
  }
}

variable "appsync_channel_handler_path" {
  description = "Path to the AppSync Events JS channel namespace handler source."
  type        = string
  default     = ""
}

variable "enable_admin_auth_flow" {
  description = "Enable IAM-gated ALLOW_ADMIN_USER_PASSWORD_AUTH on the SPA client and allow the aws.cognito.signin.user.admin scope alongside openid on JWT routes so sandbox integration tests can obtain real Cognito tokens via AdminInitiateAuth. Keep false in dev."
  type        = bool
  default     = false
}

variable "role_permissions_boundary_arn" {
  description = "Optional IAM permissions boundary ARN attached to control-plane Lambda and Scheduler execution roles (used by CI sandboxes to prevent IAM privilege escalation)."
  type        = string
  default     = null

  validation {
    condition     = var.role_permissions_boundary_arn == null || can(regex("^arn:[a-z-]+:iam::[0-9]{12}:policy/[A-Za-z0-9+=,.@_/-]+$", var.role_permissions_boundary_arn))
    error_message = "role_permissions_boundary_arn must be null or a valid IAM policy ARN without wildcards."
  }
}
