terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }

  # Only the backend uses this R2 profile. The AWS provider uses the operator's SSO profile.
  backend "s3" {
    bucket                      = "tallo-terraform-state"
    key                         = "aws-data-platform/terraform.tfstate"
    region                      = "auto"
    endpoints                   = { s3 = "https://5ceb72cd1f443572c848732581140156.r2.cloudflarestorage.com" }
    profile                     = "tallo-r2-state"
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
    use_path_style              = true
    use_lockfile                = true
  }
}
