variable "aws_region" {
  description = "Primary AWS region for the dev environment."
  type        = string
  default     = "us-east-2"
}

variable "expected_aws_account_id" {
  description = "Twelve-digit AWS account ID for the dev infrastructure CI role."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_aws_account_id))
    error_message = "expected_aws_account_id must be a twelve-digit AWS account ID."
  }
}

variable "github_repository" {
  description = "GitHub repository in owner/name form allowed to assume the dev infra CI role."
  type        = string
  default     = "rossislike/learning-lab-platform"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must use owner/name form."
  }
}

variable "github_environment" {
  description = "Dedicated GitHub Actions environment trusted by this role's OIDC trust policy (separate from app-only `dev`; restrict deployment branches to main and require reviewers)."
  type        = string
  default     = "dev-infra"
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

variable "terraform_state_key" {
  description = "Terraform state key of infra/aws/environments/dev."
  type        = string
  default     = "learning-lab-platform/dev/terraform.tfstate"
}

variable "terraform_state_kms_key_arn" {
  description = "KMS key ARN encrypting the Terraform state bucket."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]+$", var.terraform_state_kms_key_arn))
    error_message = "terraform_state_kms_key_arn must be a valid AWS KMS key ARN."
  }
}

variable "role_name" {
  description = "Name of the IAM role assumed by Dev Deploy and Dev Destroy GitHub Actions workflows."
  type        = string
  default     = "learning-lab-dev-infra-ci"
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
