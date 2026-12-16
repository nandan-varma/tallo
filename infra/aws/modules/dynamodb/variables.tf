variable "table_name" {
  type = string
}

variable "read_capacity" {
  type    = number
  default = 10

  validation {
    condition     = var.read_capacity >= 1 && var.read_capacity <= 25
    error_message = "Provisioned RCUs must stay within the free tier (1-25)."
  }
}

variable "write_capacity" {
  type    = number
  default = 10

  validation {
    condition     = var.write_capacity >= 1 && var.write_capacity <= 25
    error_message = "Provisioned WCUs must stay within the free tier (1-25)."
  }
}
