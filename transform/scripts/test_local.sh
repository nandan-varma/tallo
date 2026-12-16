#!/usr/bin/env bash
# Local dbt fixture test: generates a small deterministic raw lake, builds all models,
# runs all tests, and publishes marts (Parquet + manifest) to a local directory.
set -euo pipefail
cd "$(dirname "$0")/.."
PYTHON="${PYTHON:-python3}"
TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
TMP_DIR="$(mktemp -d "$TMP_BASE/tallo-dbt-fixture.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
"$PYTHON" scripts/make_fixture.py "$TMP_DIR/raw"
export DBT_DUCKDB_PATH="$TMP_DIR/tallo.duckdb"
VARS="{\"raw_base\": \"$TMP_DIR/raw\", \"marts_base\": \"$TMP_DIR/marts\", \"as_of_date\": \"2026-12-14\", \"lookback_days\": 28}"
dbt seed --profiles-dir . --target local --vars "$VARS" --no-partial-parse
dbt run --profiles-dir . --target local --vars "$VARS" --no-partial-parse
dbt test --profiles-dir . --target local --vars "$VARS" --no-partial-parse
mkdir -p "$TMP_DIR/marts/postings_current" "$TMP_DIR/marts/employer_activity" "$TMP_DIR/marts/platform_freshness"
dbt run-operation publish_marts --profiles-dir . --target local --vars "$VARS" --no-partial-parse
test -f "$TMP_DIR/marts/postings_current/part-00000.parquet"
test -f "$TMP_DIR/marts/employer_activity/part-00000.parquet"
test -f "$TMP_DIR/marts/platform_freshness/part-00000.parquet"
test -f "$TMP_DIR/marts/manifest.json"
"$PYTHON" scripts/check_fixture.py "$TMP_DIR/marts"
