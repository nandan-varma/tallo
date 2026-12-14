provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      project    = "tallo"
      managed_by = "terraform"
      component  = "aws-data-platform"
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}
