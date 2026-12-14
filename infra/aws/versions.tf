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

  # Partial configuration: init with -backend-config=backend.hcl or -backend=false.
  # The bucket, endpoints and credentials for R2 are passed at init time so secrets
  # never live in this repository. See README.md ("State").
  backend "s3" {}
}
