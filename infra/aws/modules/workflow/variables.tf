variable "name_prefix" {
  type = string
}

variable "account_id" {
  type = string
}

variable "region" {
  type = string
}

variable "enabled" {
  type = bool
}

variable "schedules" {
  type = map(object({
    expression = string
    lambda_arn = string
  }))
}
