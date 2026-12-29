variable "aws_region" {
  description = "AWS region where branch sandboxes are provisioned."
  type        = string
  default     = "us-east-2"
}

variable "expected_aws_account_id" {
  description = "Twelve-digit AWS account ID for the sandbox CI role."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_aws_account_id))
    error_message = "expected_aws_account_id must be a twelve-digit AWS account ID."
  }
}

variable "github_repository" {
  description = "GitHub repository in owner/name form allowed to assume the sandbox CI role."
  type        = string
  default     = "rossislike/learning-lab-platform"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must use owner/name form."
  }
}

variable "github_environment" {
  description = "GitHub Actions environment trusted by the sandbox CI role OIDC trust policy."
  type        = string
  default     = "sandbox"
}

variable "github_sub_claim_prefix" {
  description = "Optional immutable OIDC subject prefix from `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`."
  type        = string
  default     = null
}

variable "terraform_state_bucket" {
  description = "S3 bucket storing Terraform state (from bootstrap/terraform-backend)."
  type        = string
}

variable "terraform_state_kms_key_arn" {
  description = "KMS key ARN encrypting the Terraform state bucket."
  type        = string
}

variable "role_name" {
  description = "Name of the IAM role assumed by the GitHub Actions sandbox workflow."
  type        = string
  default     = "learning-lab-sandbox-ci"
}

variable "create_github_oidc_provider" {
  description = "Set true only if the account does not already have the token.actions.githubusercontent.com OIDC provider."
  type        = bool
  default     = false
}

variable "github_oidc_thumbprints" {
  description = "Thumbprints used when create_github_oidc_provider is true."
  type        = list(string)
  default     = ["6938fd4d98bab03faadb97b34396831e3780aea1", "1c58a3a8518e8759bf075b76b750d4f2df264fcd"]
}
