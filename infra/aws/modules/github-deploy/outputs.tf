output "role_arn" {
  description = "IAM role ARN for the optional legacy app-only GitHub Actions deploy role."
  value       = aws_iam_role.deploy.arn
}
