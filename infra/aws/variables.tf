variable "aws_region" {
  description = "AWS region for every resource in this stack."
  type        = string
  default     = "us-east-2"
}

variable "alert_email" {
  description = "Address subscribed to the operations SNS topic."
  type        = string
  default     = "nandanvarma.me@gmail.com"
}

variable "tallo_api_url" {
  description = "Base URL of the Tallo API worker (the existing D1/R2 ingest path)."
  type        = string
  default     = "https://tallo-api.nandan.fyi"
}

variable "r2_bucket" {
  description = "Cloudflare R2 bucket holding the raw evidence lake, scratch plans and dbt marts."
  type        = string
  default     = "tallo-data-lake"
}

variable "ssm_ingest_token_param" {
  description = "SSM Parameter Store name (SecureString) holding TALLO_INGEST_TOKEN."
  type        = string
  default     = "/tallo/ingest-token"
}

variable "ssm_r2_access_key_param" {
  description = "SSM Parameter Store name (SecureString) holding the R2 access key id."
  type        = string
  default     = "/tallo/r2/access-key-id"
}

variable "ssm_r2_secret_key_param" {
  description = "SSM Parameter Store name (SecureString) holding the R2 secret access key."
  type        = string
  default     = "/tallo/r2/secret-access-key"
}

variable "ssm_r2_account_id_param" {
  description = "SSM Parameter Store name (String) holding the Cloudflare account id for R2."
  type        = string
  default     = "/tallo/r2/account-id"
}

variable "schedules_enabled" {
  description = "Enable scheduled collection and compaction after verifying the deployment."
  type        = bool
  default     = true
}

variable "max_boards_per_run" {
  description = "Upper bound on boards dispatched per daily run; caps work and cost."
  type        = number
  default     = 20

  validation {
    condition     = var.max_boards_per_run >= 1 && var.max_boards_per_run <= 20 && floor(var.max_boards_per_run) == var.max_boards_per_run
    error_message = "max_boards_per_run must be an integer between 1 and 20."
  }
}

variable "daily_worker_seconds_budget" {
  description = "Estimated worker wall-clock seconds the dispatcher may enqueue per day."
  type        = number
  default     = 600

  validation {
    condition     = var.daily_worker_seconds_budget >= 600 && var.daily_worker_seconds_budget <= 3600
    error_message = "Keep the daily worker seconds budget between 600 and 3,600 so the monthly GB-seconds stay inside the free tier."
  }
}

variable "dynamodb_read_capacity" {
  description = "Provisioned RCUs for the single pipeline table (free tier allows 25)."
  type        = number
  default     = 10

  validation {
    condition     = var.dynamodb_read_capacity >= 1 && var.dynamodb_read_capacity <= 25
    error_message = "Stay inside the Always Free DynamoDB allowance: 1-25 provisioned RCUs."
  }
}

variable "dynamodb_write_capacity" {
  description = "Provisioned WCUs for the single pipeline table (free tier allows 25)."
  type        = number
  default     = 10

  validation {
    condition     = var.dynamodb_write_capacity >= 1 && var.dynamodb_write_capacity <= 25
    error_message = "Stay inside the Always Free DynamoDB allowance: 1-25 provisioned WCUs."
  }
}
