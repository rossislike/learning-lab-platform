output "api_url" {
  description = "Base HTTPS URL of the API Gateway HTTP API control plane."
  value       = aws_apigatewayv2_api.control_plane.api_endpoint
}

output "api_execution_arn" {
  description = "API Gateway execution ARN (for optional IAM SigV4 runner policies)."
  value       = aws_apigatewayv2_api.control_plane.execution_arn
}

output "dynamodb_table_name" {
  description = "Name of the single-table DynamoDB control-plane table."
  value       = aws_dynamodb_table.control_plane.name
}

output "dynamodb_table_arn" {
  description = "ARN of the single-table DynamoDB control-plane table."
  value       = aws_dynamodb_table.control_plane.arn
}

output "cognito_user_pool_id" {
  description = "Cognito User Pool ID for learner authentication."
  value       = aws_cognito_user_pool.learners.id
}

output "cognito_client_id" {
  description = "Cognito public SPA app client ID (PKCE)."
  value       = aws_cognito_user_pool_client.spa.id
}

output "cognito_domain" {
  description = "Full HTTPS URL of the Cognito Managed Login domain."
  value       = "https://${aws_cognito_user_pool_domain.learners.domain}.auth.${var.aws_region}.amazoncognito.com"
}

output "appsync_events_http_domain" {
  description = "AppSync Events HTTP publish domain."
  value       = aws_appsync_api.events.dns["HTTP"]
}

output "appsync_events_realtime_domain" {
  description = "AppSync Events WebSocket realtime domain."
  value       = aws_appsync_api.events.dns["REALTIME"]
}

output "runner_secret_arn" {
  description = "Secrets Manager ARN storing RUNNER_SHARED_SECRET."
  value       = aws_secretsmanager_secret.runner_shared_secret.arn
}

output "admin_lambda_name" {
  description = "Function name of the IAM-only admin Lambda (seedCatalog, approveArtifact, grantOperator)."
  value       = aws_lambda_function.control_plane["admin"].function_name
}

output "admin_lambda_arn" {
  description = "ARN of the IAM-only admin Lambda."
  value       = aws_lambda_function.control_plane["admin"].arn
}

output "lambda_function_names" {
  description = "Map of logical Lambda key (api, sweep, streamPublisher, admin) to AWS function name."
  value       = { for k, fn in aws_lambda_function.control_plane : k => fn.function_name }
}

output "lambda_function_arns" {
  description = "List of ARNs for all control-plane Lambda functions."
  value       = [for fn in aws_lambda_function.control_plane : fn.arn]
}

output "stream_dlq_url" {
  description = "SQS URL of the DynamoDB stream publisher DLQ."
  value       = aws_sqs_queue.stream_dlq.url
}

output "sweep_dlq_url" {
  description = "SQS URL of the session sweep DLQ."
  value       = aws_sqs_queue.sweep_dlq.url
}
