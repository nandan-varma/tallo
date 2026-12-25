# Tallo AWS canary

A daily check, from a second network, that collection still works end to end. The Mac menu-bar sweep collects
every board; this collects a small sample and alarms when it cannot. Tallo's API, catalog and ingest stay on
Cloudflare. To switch it off, apply with `-var=schedules_enabled=false`.

```mermaid
flowchart LR
  EB["EventBridge Scheduler<br/>cron(0 8 * * ? *)"] --> L["Lambda tallo-canary<br/>arm64, 512 MB, 10 min"]
  SSM[("SSM /tallo/ingest-token")] -.->|GetParameter| L
  L -->|"POST /v1/sources/claim (≤20)"| API["Tallo API Worker"]
  L -->|"list + ingest protocol"| API
  L -->|GET| Boards["Ashby, Greenhouse,<br/>Lever boards"]
  L -->|"Errors ≥ 1"| CW["CloudWatch alarm"] --> SNS["SNS tallo-alerts<br/>(email)"]
```

`apps/aws/src/canary.ts` claims up to `boards_per_run` (20) due Ashby, Greenhouse and Lever boards that are not
`egress: local` (`POST /v1/sources/claim`; these platforms list a whole board, descriptions included, in one
request). It collects four at a time with the same engine and ingest client as the Mac, giving each board at least
60 s and keeping 30 s of the invocation in reserve. A board another run holds (409) counts as busy, not failed. If
any board fails, the invocation throws and the alarm emails. Retries are off: the next day's run is the retry.

## Deploy or update from the Mac

```sh
pnpm install --frozen-lockfile
pnpm --filter @tallo/aws build
bash infra/aws/terraform.sh init
bash infra/aws/terraform.sh plan -out=.terraform/tallo.tfplan
bash infra/aws/terraform.sh apply .terraform/tallo.tfplan
```

`terraform.sh` uses the `nandan` SSO profile unless `AWS_PROFILE` is set. It reads the state credential from
Standard SSM and writes it only to a temporary credentials file. Terraform's S3 backend is R2
(`tallo-terraform-state`) with a lockfile. CI (`terraform-plan.yml`) builds the Lambda and validates the plan.

The operator provisions these parameters outside Terraform, so their values never reach state (Standard
SecureStrings with `alias/aws/ssm`; enter them from a private file with `aws ssm put-parameter --value file://…`,
then delete the file):

| SSM path | Purpose |
| --- | --- |
| `/tallo/ingest-token` | Also the API Worker secret `AWS_INGEST_TOKEN`; the Mac keeps its own `INGEST_TOKEN` |
| `/tallo/r2/state/access-key-id`, `/tallo/r2/state/secret-access-key` | R2 token scoped to `tallo-terraform-state`, for `terraform.sh` only; the Lambda cannot read it |

The SNS subscription emails only after the recipient confirms it.

## AWS cost: $0/month, inside the Always Free allowances

| Service | Monthly use | Free allowance |
| --- | ---: | ---: |
| Lambda | 31 invocations, at most ~9,300 GB-s (every run to its 10-minute timeout) | 1M requests, 400,000 GB-s |
| EventBridge Scheduler | 31 deliveries | 14M invocations |
| CloudWatch and SNS | 1 alarm, 3-day log retention, email only on alarm transitions | 10 alarms, 5 GB logs, 1,000 emails |
| SSM and KMS | 1 SecureString read per cold start | standard throughput, 20,000 KMS requests |

No S3 buckets, DynamoDB tables, queues, customer KMS keys, Secrets Manager secrets or VPC resources. Check usage
with `aws freetier get-free-tier-usage`; Cost Explorer charges per API call. Keep the first-cent budget email as an
independent signal.
