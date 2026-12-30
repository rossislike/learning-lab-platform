output "dev_infra_ci_role_arn" {
  description = "Set this as the AWS_DEV_INFRA_ROLE_ARN variable on the `dev-infra` GitHub environment (or repository)."
  value       = aws_iam_role.dev_infra_ci.arn
}

output "dev_infra_ci_role_name" {
  value = aws_iam_role.dev_infra_ci.name
}

output "dev_role_permissions_boundary_arn" {
  description = "Set this as the AWS_DEV_ROLE_BOUNDARY_ARN variable on the `dev-infra` GitHub environment (or repository)."
  value       = aws_iam_policy.dev_role_boundary.arn
}
