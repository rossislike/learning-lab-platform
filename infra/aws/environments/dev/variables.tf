variable "aws_region" {
  description = "Region for the dev environment."
  type        = string
  default     = "us-east-2"
}

variable "expected_aws_account_id" {
  description = "Twelve-digit AWS account ID this root may deploy to."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_aws_account_id))
    error_message = "expected_aws_account_id must be a twelve-digit AWS account ID."
  }
}

variable "parent_domain" {
  description = "Parent DNS name; the app is app.dev.<parent_domain> (config/hosted-environments.json)."
  type        = string
}

variable "dns_zone_name" {
  description = "Existing Route 53 public zone holding parent_domain (defaults to parent_domain). Ignored when create_dns_zone is true."
  type        = string
  default     = null
}

variable "create_dns_zone" {
  description = "Create a hosted zone for dev.<parent_domain> and delegate it from the parent by hand."
  type        = bool
  default     = false
}

variable "kubernetes_version" {
  description = "EKS Kubernetes version (standard support only; see modules/eks-platform)."
  type        = string
  default     = "1.37"
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "CIDRs allowed to reach the public EKS API endpoint."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "cluster_admin_principal_arns" {
  description = "Extra IAM principals granted cluster-admin. Do not list the applying principal: it is admin already through its bootstrap access entry, and a duplicate entry fails."
  type        = list(string)
  default     = []
}

variable "alert_email" {
  description = "Email for alarm and budget notifications (confirm the SNS subscription once)."
  type        = string
  default     = null
}

variable "daily_cost_budget_usd" {
  type    = number
  default = 10
}

variable "gateway_alb_arn_suffix" {
  description = "From `npm run deploy:dev -- status` after the first chart install; enables the gateway 5xx alarm."
  type        = string
  default     = null
}

variable "enable_legacy_github_deploy_role" {
  description = "Create the optional legacy app-only GitHub Actions deploy role (trusting the `dev` GitHub environment) and its EKS cluster-admin access entry. Leave false when using the unified Dev Deploy / Dev Destroy workflows."
  type        = bool
  default     = false
}

variable "github_repository" {
  description = "Repository for the optional legacy github_deploy role (used only when enable_legacy_github_deploy_role is true; its `dev` GitHub environment must restrict deployment branches to `main` only)."
  type        = string
  default     = "rossislike/learning-lab-platform"
}

# The backend this root is initialised with (config/aws-terraform-backends.json);
# used by the optional legacy github_deploy role when enabled.
variable "terraform_state_bucket" {
  type    = string
  default = "learning-lab-platform-production-tfstate-442359104502-us-east-2"
}

variable "terraform_state_key" {
  type    = string
  default = "learning-lab-platform/dev/terraform.tfstate"
}

variable "terraform_state_kms_key_arn" {
  type    = string
  default = "arn:aws:kms:us-east-2:442359104502:key/9f9a0f69-8e3b-4181-aa71-adfaa5c28064"
}

variable "github_sub_claim_prefix" {
  description = "OIDC subject prefix for the optional legacy github_deploy role (used only when enable_legacy_github_deploy_role is true; for Dev Deploy/Dev Destroy set github_sub_claim_prefix in infra/aws/bootstrap/dev-infra-ci/terraform.tfvars)."
  type        = string
  default     = null
}

variable "role_permissions_boundary_arn" {
  description = "Optional IAM permissions boundary ARN attached to every learning-lab-dev-* IAM role (required when applied via Dev Deploy CI)."
  type        = string
  default     = null

  validation {
    condition     = var.role_permissions_boundary_arn == null || can(regex("^arn:[a-z-]+:iam::[0-9]{12}:policy/[A-Za-z0-9+=,.@_/-]+$", var.role_permissions_boundary_arn))
    error_message = "role_permissions_boundary_arn must be null or a valid IAM policy ARN without wildcards."
  }
}
