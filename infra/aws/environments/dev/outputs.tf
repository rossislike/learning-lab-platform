# Everything scripts/deploy-dev.mjs needs (`terraform output -json`).

output "cluster_name" {
  value = module.platform.cluster_name
}

output "cluster_dns_ip" {
  description = "Cluster DNS service address (<service CIDR>.10). The sessions egress NetworkPolicy allows DNS to it (sessions.dnsServiceIp)."
  value       = cidrhost(module.platform.service_ipv4_cidr, 10)
}

output "vpc_id" {
  description = "deploy:dev teardown waits for the Ingress load balancer in this VPC to go."
  value       = module.platform.vpc_id
}

output "aws_region" {
  value = var.aws_region
}

output "ecr_repository_urls" {
  value = module.platform.ecr_repository_urls
}

output "bundles_bucket" {
  value = module.platform.bundles_bucket
}

output "frontend_bucket" {
  value = module.platform.frontend_bucket
}

output "cloudfront_distribution_id" {
  value = module.platform.cloudfront_distribution_id
}

output "app_url" {
  value = module.platform.app_url
}

output "environment_domain" {
  value = module.platform.environment_domain
}

output "alb_certificate_arn" {
  value = module.platform.alb_certificate_arn
}

output "dns_zone_id" {
  value = module.platform.dns_zone_id
}

output "name_servers" {
  value = module.platform.name_servers
}

output "dispatcher_role_arn" {
  value = module.platform.dispatcher_role_arn
}

output "alerts_topic_arn" {
  value = module.platform.alerts_topic_arn
}

output "github_deploy_role_arn" {
  description = "Optional legacy app-only GitHub Actions deploy role ARN (null unless enable_legacy_github_deploy_role is true)."
  value       = var.enable_legacy_github_deploy_role ? module.github_deploy[0].role_arn : null
}

output "api_url" {
  description = "Base HTTPS URL of the serverless control-plane HTTP API."
  value       = module.control_plane.api_url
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
