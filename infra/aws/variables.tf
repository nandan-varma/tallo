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

variable "ssm_ingest_token_param" {
  description = "SSM Parameter Store name (SecureString) holding TALLO_INGEST_TOKEN."
  type        = string
  default     = "/tallo/ingest-token"
}

variable "schedules_enabled" {
  description = "Enable the daily canary after verifying the deployment."
  type        = bool
  default     = true
}

variable "boards_per_run" {
  description = "Due Ashby, Greenhouse and Lever boards the daily canary claims and collects."
  type        = number
  default     = 20

  validation {
    condition     = var.boards_per_run >= 1 && var.boards_per_run <= 50 && floor(var.boards_per_run) == var.boards_per_run
    error_message = "boards_per_run must be an integer between 1 and 50 (the claim route's limit)."
  }
}
