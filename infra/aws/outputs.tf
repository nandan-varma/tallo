output "canary_lambda_name" {
  value = module.canary_lambda.function_name
}

output "schedule_names" {
  value = module.workflow.schedule_names
}

output "alerts_topic_arn" {
  value = aws_sns_topic.alerts.arn
}
