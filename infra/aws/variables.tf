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

variable "schedule_expression" {
  description = "EventBridge Scheduler cron for the daily collection dispatch (UTC)."
  type        = string
  default     = "cron(0 8 * * ? *)"
}

variable "compaction_schedule_expression" {
  description = "EventBridge Scheduler cron for landing-zone compaction (UTC)."
  type        = string
  default     = "cron(5 * * * ? *)"
}

variable "max_boards_per_run" {
  description = "Upper bound on boards dispatched per daily run; caps work and cost."
  type        = number
  default     = 2000

  validation {
    condition     = var.max_boards_per_run >= 1 && var.max_boards_per_run <= 5000
    error_message = "max_boards_per_run must be between 1 and 5000."
  }
}

variable "daily_worker_seconds_budget" {
  description = "Estimated worker wall-clock seconds the dispatcher may enqueue per day (512 MB -> 0.5 GB-s/s; 18,000 s/day is 270,000 GB-s/month, inside the 400,000 GB-s free tier)."
  type        = number
  default     = 18000

  validation {
    condition     = var.daily_worker_seconds_budget >= 600 && var.daily_worker_seconds_budget <= 24000
    error_message = "Keep the daily worker seconds budget between 600 and 24,000 so the monthly GB-seconds stay inside the free tier."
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

variable "worker_memory_mb" {
  description = "Memory for the SQS collection worker (512 MB keeps GB-seconds inside the free tier)."
  type        = number
  default     = 512
}

variable "worker_timeout_seconds" {
  description = "Lambda timeout for the collection worker; must stay below the SQS visibility timeout (960 s)."
  type        = number
  default     = 900
}

variable "worker_max_concurrency" {
  description = "Worker cap via the SQS event source mapping scaling_config.maximum_concurrency (2-5). The account only has 10 concurrent executions, so no function reserves concurrency."
  type        = number
  default     = 5

  validation {
    condition     = var.worker_max_concurrency >= 2 && var.worker_max_concurrency <= 5
    error_message = "worker_max_concurrency must be between 2 and 5 (Lambda account concurrency is 10)."
  }
}

variable "dispatcher_memory_mb" {
  description = "Memory for the daily dispatcher."
  type        = number
  default     = 512
}

variable "compactor_memory_mb" {
  description = "Memory for the hourly R2 landing-zone compactor."
  type        = number
  default     = 512
}

variable "github_repo" {
  description = "GitHub repository (owner/name) allowed to assume the read-only plan role via OIDC."
  type        = string
  default     = "nandan-varma/tallo"
}

variable "create_github_oidc" {
  description = "Create the GitHub OIDC provider and read-only Terraform plan role."
  type        = bool
  default     = true
}

variable "lambda_dist_dir" {
  description = "Directory containing built Lambda bundles (dispatcher/, worker/, compactor/). Null uses the checked-in placeholder handlers until the first build."
  type        = string
  default     = null
}
