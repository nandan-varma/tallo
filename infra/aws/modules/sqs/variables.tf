variable "name_prefix" {
  type = string
}

variable "visibility_timeout_seconds" {
  description = "Must be longer than the worker Lambda timeout so an in-flight board is not redelivered."
  type        = number
  default     = 960
}

variable "max_receive_count" {
  description = "Deliveries before a message moves to the dead-letter queue."
  type        = number
  default     = 3
}
