variable "name_prefix" {
  type = string
}

variable "alerts_topic_arn" {
  type = string
}

variable "dlq_queue_name" {
  type = string
}

variable "worker_function_name" {
  type = string
}

variable "dispatcher_function_name" {
  type = string
}

variable "compactor_function_name" {
  type = string
}

variable "state_machine_arn" {
  type = string
}
