variable "name" {
  type = string
}

variable "source_dir" {
  description = "Directory containing the built handler bundle (index.mjs)."
  type        = string
}

variable "handler" {
  type    = string
  default = "index.handler"
}

variable "runtime" {
  type    = string
  default = "nodejs22.x"
}

variable "memory_size" {
  type    = number
  default = 512
}

variable "timeout" {
  description = "Lambda timeout in seconds."
  type        = number
  default     = 300

  validation {
    condition     = var.timeout >= 3 && var.timeout <= 900
    error_message = "Lambda timeout must be between 3 and 900 seconds."
  }
}

variable "reserved_concurrency" {
  description = "Reserved concurrency, always a positive number to cap blast radius."
  type        = number

  validation {
    condition     = var.reserved_concurrency >= 1 && var.reserved_concurrency <= 10
    error_message = "Keep reserved concurrency small (1-10) so a runaway cannot cost the free tier."
  }
}

variable "environment" {
  type    = map(string)
  default = {}
}

variable "policy_statements" {
  description = "Additional IAM statements (logs permissions are added automatically)."
  type        = any
  default     = []
}

variable "log_retention_days" {
  description = "CloudWatch log retention; 7 days keeps stored logs far inside the free tier."
  type        = number
  default     = 7
}
