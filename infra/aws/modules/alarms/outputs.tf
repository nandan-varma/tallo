output "alarm_names" {
  value = [
    aws_cloudwatch_metric_alarm.dlq_depth.alarm_name,
    aws_cloudwatch_metric_alarm.worker_errors.alarm_name,
    aws_cloudwatch_metric_alarm.dispatcher_errors.alarm_name,
    aws_cloudwatch_metric_alarm.compactor_errors.alarm_name,
    aws_cloudwatch_metric_alarm.state_machine_failed.alarm_name,
  ]
}
