output "sandbox_ci_role_arn" {
  description = "Set this as the AWS_SANDBOX_ROLE_ARN GitHub repository (or `sandbox` environment) variable."
  value       = aws_iam_role.sandbox_ci.arn
}

output "sandbox_ci_role_name" {
  description = "Name of the IAM role assumed by the GitHub Actions sandbox workflow."
  value       = aws_iam_role.sandbox_ci.name
}

output "sandbox_role_permissions_boundary_arn" {
  description = "Set this as the AWS_SANDBOX_ROLE_BOUNDARY_ARN GitHub repository (or `sandbox` environment) variable."
  value       = aws_iam_policy.sandbox_role_boundary.arn
}
