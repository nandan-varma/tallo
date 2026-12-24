# Tallo AWS sample pipeline

Status: supported canary path. It runs a small daily sample (EventBridge 08:00 UTC dispatch,
~13 runs/day measured in D1 as runner `aws-lambda`), sized within AWS free usage so we know it
keeps working. The Mac runner and menu-bar app collect everything else; this is not the primary
path and may become it later. To switch it off, set the Terraform variable `schedules_enabled = false`
(or apply with `-var=schedules_enabled=false`); nothing then dispatches or compacts.

Tallo's public API, catalog and ingest stay on Cloudflare Workers, D1 and R2. Run full sweeps and
local-egress boards on the Mac using the existing runner. The AWS stack collects a small daily
sample of up to 20 due, cloud-eligible Ashby, Greenhouse and Lever boards. These boards include
posting details in their listings. The sample cannot keep the whole catalog fresh.

EventBridge Scheduler invokes the dispatcher Lambda at 08:00 UTC. It reads the due schedule from
D1 through the Tallo API and sends one SQS message per selected board. Two concurrent worker Lambda
invocations at most use the existing collector and ingest protocol. Each board gets two slices at
most; hitting the slice limit marks the run partial so it cannot close jobs. The provisioned
DynamoDB table holds source claims, run metadata, deduplication keys and host rate-limit state.

At 12:05 UTC, EventBridge Scheduler invokes the compactor Lambda. It converts gzip newline JSON
under `landing/` to partitioned Parquet under `raw/` in Cloudflare R2 (`tallo-data-lake`). The
Mac runs dbt and DuckDB by hand, reads that Parquet and publishes `marts/` to the same bucket.
GitHub Actions builds and validates Terraform and runs dbt against fixtures. See
[the lake contracts and discovery notes](../../docs/aws-data-platform.md).

## Deploy or update from the Mac

```sh
pnpm install --frozen-lockfile
pnpm --filter @tallo/aws build
bash infra/aws/terraform.sh init
bash infra/aws/terraform.sh plan -out=.terraform/tallo.tfplan
bash infra/aws/terraform.sh apply .terraform/tallo.tfplan
```

`terraform.sh` uses the `nandan` SSO profile unless you set `AWS_PROFILE`. It reads the state
credential from Standard SSM and writes it only to a temporary credentials file. Terraform's S3
backend points to R2 (`tallo-terraform-state`) and uses a lockfile. The AWS provider uses SSO.

When bootstrapping a new deployment, apply with `-var=schedules_enabled=false` and enable the
schedules after testing. The operator provisions these credentials separately from Terraform so
their values are absent from state:

| SSM paths | Purpose |
| --- | --- |
| `/tallo/r2/account-id` | Cloudflare account ID (String) |
| `/tallo/r2/access-key-id`, `/tallo/r2/secret-access-key` | R2 Object Read & Write token, scoped to `tallo-data-lake` |
| `/tallo/r2/state/access-key-id`, `/tallo/r2/state/secret-access-key` | Separate R2 token scoped to `tallo-terraform-state`; Lambda roles cannot read these |
| `/tallo/ingest-token` | Random token also deployed as Cloudflare Worker secret `AWS_INGEST_TOKEN`; the Mac runner keeps its own `INGEST_TOKEN` |

Use Standard SecureStrings and the AWS-managed `alias/aws/ssm`. Enter secrets with a private
file (`aws ssm put-parameter --value file://…`), then remove it. On `tallo-data-lake`, R2 expires
`landing/` and `raw/` after 35 days, and `work/` after 1 day. The SNS topic `tallo-alerts` emails
the subscription address after the recipient confirms. The four alarms cover the DLQ and each Lambda.

## Run dbt on the Mac

Once, create a Python 3.12 virtualenv and install the transform requirements:

```sh
uv venv --python 3.12 "$HOME/.venvs/tallo-dbt"
. "$HOME/.venvs/tallo-dbt/bin/activate"
uv pip install -r transform/requirements.txt
```

After at least one compaction writes data to all three `raw/` datasets, run from the repo root
with the virtualenv active and the `nandan` SSO session valid:

```sh
pnpm dbt:build
```

The script runs `dbt build`, including the seed and tests, and publishes the three marts and a
manifest only after the build succeeds. It reads credentials from SSM and passes them to dbt as
secret environment variables. It doesn't install a background job. For fixture-only testing,
run `bash transform/scripts/test_local.sh` in the same virtualenv.

## AWS cost: expected $0/month for this stack

This estimate assumes the account's shared Always Free allowances are available. It is a
workload estimate, not a billing cap. R2 and the Cloudflare app have separate Cloudflare billing.

| Service | 31-day operating envelope | AWS monthly allowance | Expected AWS charge |
| --- | ---: | ---: | ---: |
| Lambda | 3,782 invocations, up to 341,310 GB-s assuming every work message uses both 180-second slices and three receives and every scheduled invocation runs to timeout | 1M requests, 400,000 GB-s | $0 |
| SQS | 2 standard queues; roughly 670K empty receives assuming five idle pollers and 20-second waits, plus work and retries | 1M requests | $0 |
| EventBridge Scheduler | 62 daily dispatch and compaction deliveries combined | 14M invocations | $0 |
| DynamoDB | One Standard table, 10 provisioned RCUs and 10 WCUs by default, with short-lived run and dedupe state | 25 provisioned RCUs, 25 WCUs and 25 GB | $0 |
| CloudWatch and SNS | 4 standard alarms, no custom metrics, 3-day Lambda log retention; email only on alarm transitions | 10 standard alarms, 5 GB logs, 1,000 SNS email deliveries | $0 |
| SSM and KMS | 6 Standard parameters, 5 SecureStrings; even a cold start on every planned invocation stays below 20,000 KMS operations | Standard throughput and 20,000 eligible KMS requests | $0 |
| AWS internet transfer | Only a small sample sends evidence and ingest data to Cloudflare; monitor actual transfer | 100 GB aggregate outbound | $0 expected |

The Lambda account quota is 10, so AWS does not allow reserved concurrency here. The SQS
event source mapping caps the collector at 2 concurrent invocations; scheduled Lambdas run
daily, with retries disabled. Keep the existing first-cent budget email as an independent
signal. There are no AWS S3 buckets, customer KMS keys, Secrets Manager secrets or VPC resources
in this stack.
