output "table_name" {
  description = "Single DynamoDB table holding source state, run ledger, dedupe keys (TTL) and host gates."
  value       = module.dynamodb.table_name
}

output "table_arn" {
  value = module.dynamodb.table_arn
}

output "queue_url" {
  description = "SQS work queue URL (one message = one board start or slice continuation)."
  value       = module.sqs.queue_url
}

output "queue_arn" {
  value = module.sqs.queue_arn
}

output "dlq_url" {
  description = "Dead-letter queue URL."
  value       = module.sqs.dlq_url
}

output "dispatcher_lambda_name" {
  value = module.dispatcher_lambda.function_name
}

output "worker_lambda_name" {
  value = module.worker_lambda.function_name
}

output "worker_lambda_arn" {
  value = module.worker_lambda.function_arn
}

output "compactor_lambda_name" {
  value = module.compactor_lambda.function_name
}

output "schedule_names" {
  value = module.workflow.schedule_names
}

output "alerts_topic_arn" {
  value = aws_sns_topic.alerts.arn
}

output "alarm_names" {
  value = module.alarms.alarm_names
}
