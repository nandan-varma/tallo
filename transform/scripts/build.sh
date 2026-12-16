#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

read_parameter() {
  aws ssm get-parameter --profile "${AWS_PROFILE:-nandan}" --region us-east-2 --name "/tallo/r2/$1" \
    --with-decryption --output text --query 'Parameter.Value'
}

DBT_ENV_SECRET_R2_ACCESS_KEY_ID="$(read_parameter access-key-id)"
DBT_ENV_SECRET_R2_SECRET_ACCESS_KEY="$(read_parameter secret-access-key)"
account_id="$(read_parameter account-id)"
export DBT_ENV_SECRET_R2_ACCESS_KEY_ID DBT_ENV_SECRET_R2_SECRET_ACCESS_KEY
export R2_ENDPOINT="$account_id.r2.cloudflarestorage.com"

dbt build --profiles-dir . --target prod "$@"
dbt run-operation publish_marts --profiles-dir . --target prod "$@"
