#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

export AWS_PROFILE="${AWS_PROFILE:-nandan}"
umask 077
credentials="$(mktemp "${TMPDIR:-/tmp}/tallo-r2-state.XXXXXX")"
trap 'rm -f -- "$credentials"' EXIT

read_parameter() {
  aws ssm get-parameter --profile "$AWS_PROFILE" --region us-east-2 --name "/tallo/r2/state/$1" \
    --with-decryption --output text --query 'Parameter.Value'
}

access_key="$(read_parameter access-key-id)"
secret_key="$(read_parameter secret-access-key)"
printf '[tallo-r2-state]\naws_access_key_id = %s\naws_secret_access_key = %s\n' \
  "$access_key" "$secret_key" > "$credentials"
unset access_key secret_key

AWS_SHARED_CREDENTIALS_FILE="$credentials" terraform "$@"
