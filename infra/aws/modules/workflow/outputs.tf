output "state_machine_arn" {
  value = aws_sfn_state_machine.daily.arn
}

output "daily_schedule_name" {
  value = aws_scheduler_schedule.daily.name
}

output "compaction_schedule_name" {
  value = aws_scheduler_schedule.compaction.name
}
