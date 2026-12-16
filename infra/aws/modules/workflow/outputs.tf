output "schedule_names" {
  value = { for name, schedule in aws_scheduler_schedule.this : name => schedule.name }
}
