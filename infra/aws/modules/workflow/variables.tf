variable "name_prefix" {
  type = string
}

variable "account_id" {
  type = string
}

variable "state_machine_name" {
  type = string
}

variable "schedule_name" {
  type = string
}

variable "compaction_schedule_name" {
  type = string
}

variable "schedule_expression" {
  type = string
}

variable "compaction_schedule_expression" {
  type = string
}

variable "dispatcher_lambda_arn" {
  type = string
}

variable "compactor_lambda_arn" {
  type = string
}

variable "alerts_topic_arn" {
  type = string
}
