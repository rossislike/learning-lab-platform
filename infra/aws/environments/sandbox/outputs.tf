# Outputs consumed by scripts/deploy-sandbox.mjs and scripts/sandbox-integration-test.mjs.

output "sandbox_name" {
  description = "Resource prefix of this branch sandbox."
  value       = var.sandbox_name
}

output "branch_name" {
  description = "Git branch name linked to this sandbox."
  value       = var.branch_name
}

output "aws_region" {
  description = "AWS region of this sandbox."
  value       = var.aws_region
}

output "app_url" {
  description = "Canonical HTTPS origin configured for CORS and Cognito callbacks."
  value       = local.app_url
}

output "api_url" {
  description = "Base HTTPS URL of the serverless control-plane HTTP API."
  value       = module.control_plane.api_url
}

output "api_execution_arn" {
  description = "API Gateway execution ARN."
  value       = module.control_plane.api_execution_arn
}

output "cognito_user_pool_id" {
  description = "Cognito User Pool ID for learner authentication."
  value       = module.control_plane.cognito_user_pool_id
}

output "cognito_client_id" {
  description = "Cognito public SPA app client ID."
  value       = module.control_plane.cognito_client_id
}

output "cognito_domain" {
  description = "Cognito Managed Login HTTPS domain."
  value       = module.control_plane.cognito_domain
}

output "appsync_events_http_domain" {
  description = "AppSync Events HTTP publish domain."
  value       = module.control_plane.appsync_events_http_domain
}

output "appsync_events_realtime_domain" {
  description = "AppSync Events WebSocket realtime domain."
  value       = module.control_plane.appsync_events_realtime_domain
}

output "dynamodb_table_name" {
  description = "Single-table DynamoDB control-plane table name."
  value       = module.control_plane.dynamodb_table_name
}

output "runner_secret_arn" {
  description = "Secrets Manager ARN storing RUNNER_SHARED_SECRET."
  value       = module.control_plane.runner_secret_arn
}

output "admin_lambda_name" {
  description = "IAM-only admin Lambda function name."
  value       = module.control_plane.admin_lambda_name
}

output "lambda_function_names" {
  description = "Map of control-plane Lambda keys to function names."
  value       = module.control_plane.lambda_function_names
}

output "stream_dlq_url" {
  description = "SQS URL of the DynamoDB stream publisher DLQ."
  value       = module.control_plane.stream_dlq_url
}

output "sweep_dlq_url" {
  description = "SQS URL of the session sweep DLQ."
  value       = module.control_plane.sweep_dlq_url
}
