# Tallo AWS data platform (Always Free)

Terraform for the AWS collection and ETL layer. It keeps the existing Cloudflare Workers, D1 and
`tallo-blobs` untouched: the collector calls the existing Tallo ingest API with the existing
ingest token (the same protocol the Mac runner uses), and the new R2 bucket `tallo-data-lake` holds
raw evidence Parquet and dbt marts. Design notes and discovery findings:
[`docs/aws-data-platform.md`](../../docs/aws-data-platform.md).

## Architecture

```mermaid
flowchart LR
  subgraph CF["Cloudflare (existing production, read/write via existing API)"]
    API["tallo-api Worker<br/>/v1/runs, /v1/jobs, /v1/blobs/*"]
    D1[("D1 tallo<br/>jobs, runs, sources")]
    BLOBS[("R2 tallo-blobs<br/>jd + raw packs")]
    WEB["tallo-web"]
    API --- D1
    API --- BLOBS
    WEB --> API
  end

  subgraph AWS["AWS us-east-2 (Always Free only)"]
    SCH["EventBridge Scheduler<br/>daily 08:00 UTC"]
    SFN["Step Functions Standard<br/>tallo-daily-pipeline (2-3 transitions/day)"]
    DISP["Dispatcher Lambda<br/>one per daily SFN execution"]
    Q["SQS tallo-collect<br/>visibility 960 s"]
    DLQ["SQS tallo-collect-dlq<br/>14-day retention"]
    W["Worker Lambda<br/>SQS ESM max concurrency 5, 512 MB"]
    DDB[("DynamoDB tallo-pipeline<br/>source state, run ledger, dedupe TTL, host gate")]
    SSM["SSM Parameter Store<br/>SecureString (AWS-managed key)"]
    SCH2["EventBridge Scheduler<br/>hourly compaction"]
    COMP["Compactor Lambda<br/>hourly, one invocation at a time"]
    CW["CloudWatch alarms (5)<br/>basic metrics only, 7-day logs"]
    SNS["SNS topic tallo-alerts"]
    SCH --> SFN --> DISP
    DISP -->|SendMessageBatch| Q
    Q --> W
    Q -. "maxReceiveCount 3" .-> DLQ
    W <--> DDB
    DISP --> DDB
    W -->|existing ingest protocol| API
    W -->|"landing/*.ndjson.gz"| LAKE
    SCH2 --> COMP
    LAKE --> COMP --> RAW
    W --> SSM
    COMP --> SSM
    CW --> SNS
    DDB -. metrics .-> CW
    DLQ -. metrics .-> CW
  end

  subgraph GH["GitHub Actions"]
    PLAN["terraform plan (OIDC read-only role)"]
    DBT["dbt-duckdb build, tests, publish marts"]
  end

  subgraph R2["Cloudflare R2 tallo-data-lake (new bucket)"]
    LAKE["landing/ date=.../platform=.../"]
    RAW["raw/{postings,observations,runs}/<br/>platform=.../date=.../part-00000.parquet"]
    SCRATCH["work/<runId>/ plan + raw parts"]
    MARTS["marts/postings_current,<br/>employer_activity, platform_freshness"]
  end

  W --> SCRATCH
  DBT -->|httpfs S3 API| RAW
  DBT --> MARTS
  PLAN -.-> AWS
```

Flow:

1. **EventBridge Scheduler** (daily 08:00 UTC) starts the **Step Functions Standard** state machine.
   The state machine's single task invokes the **Dispatcher Lambda** (retry twice on Lambda service
   errors); failures are caught, published to SNS and fail the execution.
2. **Dispatcher** reads `GET /v1/sources` from the Tallo API (the authoritative due schedule in D1),
   filters active non-local-egress boards whose `nextDueAt <= now`, claims up to 2,000 boards and
   18,000 estimated worker-seconds per day in DynamoDB, and enqueues one SQS message per board with
   `SendMessageBatch`. A run id derived from `(sourceId, UTC date)` makes a same-day dispatch
   idempotent.
3. **Worker Lambda** consumes the queue (`batch_size = 1`), runs Tallo's existing
   `@tallo/collect` engine (`begin` / `advance` / `complete`) for one board, and:
   - calls the existing Tallo ingest API with `TALLO_INGEST_TOKEN` from SSM, exactly like the Mac
     runner, so D1, FTS, dedupe, closure and `tallo-blobs` keep their invariants;
   - buffers evidence rows and writes gzip NDJSON to `landing/`;
   - updates DynamoDB source state, run ledger and per-posting dedupe keys (TTL 45 days);
   - sends a `slice` continuation message when a board's changed postings exceed 100 postings or
     480 seconds. Per-host concurrency comes from `policyForHost` and the shared gap comes from
     the `HOST#<host>/GATE` item (CAS update, `reserveSlot`, block of 8) so five workers preserve
     the same per-host politeness as the Cloudflare collector.
4. **Compactor Lambda** runs hourly; it lists `landing/`, merges new NDJSON with any existing
   compacted part for that `(dataset, platform, date)` and overwrites one Parquet object at
   `raw/<dataset>/platform=<platform>/date=<date>/part-00000.parquet`, then deletes processed
   landing objects. Datasets: `postings` (changed full raw + normalized facts), `observations`
   (every listed posting id+hash per run), `runs` (run ledger rows).
5. **dbt-duckdb** in GitHub Actions reads `raw/` over R2's S3 API (DuckDB `httpfs`), builds
   staging → intermediate → marts, runs the tests, and publishes marts as Parquet to `marts/`.
6. **Alarms** on the DLQ, Lambda errors and Step Functions failures notify
   `nandanvarma.me@gmail.com` through SNS.

The 16 boards tagged `"egress": "local"` (Amazon, Apple, Google, Meta, Netflix and some Workday/
site-specific boards) are never dispatched, matching the existing cloud collector rule. They still
need `tallo sync --local-egress` on the Mac.

## Terraform layout

| Path | What it creates |
| --- | --- |
| `versions.tf`, `providers.tf` | Terraform/provider pins, AWS region, default tags `project=tallo` |
| `variables.tf` | Region, brand/cadence, budgets, SSM parameter names, R2 bucket |
| `main.tf` | Wiring, SNS topic + email subscription, Lambda functions, SQS ESM, module calls |
| `modules/sqs` | Work queue + DLQ, SSE-SQS, redrive policy |
| `modules/dynamodb` | Provisioned single table `tallo-pipeline` with TTL |
| `modules/lambda` | Reusable zip function with 7-day log group and IAM role |
| `modules/workflow` | Step Functions state machine + hourly compaction schedule + Scheduler roles |
| `modules/alarms` | 5 basic-metric CloudWatch alarms |
| `modules/github-oidc` | GitHub OIDC provider + read-only `tallo-terraform-plan` role |
| `placeholder/` | Tiny handlers so `terraform plan` works before `apps/aws` is built |

No AWS S3 bucket, VPC, NAT, API Gateway, EC2, ECR, RDS, KMS customer key or other paid resource is
declared. `archive_file` creates the Lambda zips locally at plan time; if `dist/<name>/index.mjs`
exists it is used, otherwise the placeholder is used until stage 2 ships the built bundles.

## State (R2 S3 backend)

Terraform state lives in the separate R2 bucket `tallo-terraform-state` through Terraform's S3
backend with the R2 S3 endpoint. Copy `backend.hcl.example` to `backend.hcl` (gitignored) and fill
in the Cloudflare account id and R2 token, then:

```sh
terraform init -backend-config=backend.hcl
AWS_PROFILE=nandan terraform plan -out=tallo.tfplan
# after coordinator approval only:
AWS_PROFILE=nandan terraform apply tallo.tfplan
```

`use_lockfile` is left off because R2 locking is not guaranteed; local applies are single-operator
and CI plans run with `-lock=false`. CI plans never apply: the GitHub OIDC role only has
`ReadOnlyAccess` and the workflow is `.github/workflows/terraform-plan.yml`.

## Secrets and one-time setup (Nandan)

Nothing secret is in this repository or in Terraform state.

1. **Create the R2 buckets** (stage 2, via wrangler, or Cloudflare dashboard → R2):
   `tallo-data-lake` and `tallo-terraform-state`.
2. **Create an R2 API token** (Wrangler cannot mint R2 S3 tokens): Cloudflare dashboard → **R2
   Object Storage** → **Manage R2 API Tokens** → **Create API token**. Choose **Object Read &
   Write**, **Apply to specific buckets only** and select both `tallo-data-lake` and
   `tallo-terraform-state`. Save **Access Key ID**, **Secret Access Key** and the **Account ID**
   (already known for this account: `5ceb72cd1f443572c848732581140156`).
3. **Store secrets in SSM Parameter Store** (standard parameters are free; SecureString uses the
   AWS-managed key `alias/aws/ssm`, never printed in shell history if read from an env/file):
   ```sh
   # Run from your machine with the values loaded into env vars (do not paste them into chat).
   aws ssm put-parameter --profile nandan --region us-east-2 --name /tallo/r2/access-key-id    --type SecureString --overwrite --value "$R2_ACCESS_KEY_ID"
   aws ssm put-parameter --profile nandan --region us-east-2 --name /tallo/r2/secret-access-key --type SecureString --overwrite --value "$R2_SECRET_ACCESS_KEY"
   aws ssm put-parameter --profile nandan --region us-east-2 --name /tallo/r2/account-id       --type String       --overwrite --value "5ceb72cd1f443572c848732581140156"
   # The existing runner token from apps/runner/.env (never read by an agent):
   aws ssm put-parameter --profile nandan --region us-east-2 --name /tallo/ingest-token --type SecureString --overwrite --value "$TALLO_INGEST_TOKEN"
   ```
4. **Confirm the SNS subscription**: after apply, click the confirmation link emailed to
   `nandanvarma.me@gmail.com`.
5. **GitHub repository settings** for transform CI and plan CI:
   - secrets: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
   - variable: `AWS_PLAN_ROLE_ARN` = Terraform output `github_plan_role_arn`
6. **R2 lifecycle rule** on `tallo-data-lake`: expire `landing/` and `raw/` objects after 35 days
   and `work/` after 1 day (configured with `wrangler r2 bucket lifecycle` or the dashboard).

## Cost: staying inside the Always Free tier

The account is from 2023, so only Always Free allowances apply. All arithmetic below is per
month of 30 days and uses measured Tallo data from D1 (read-only queries, 2026-12-14):

- Active cloud-eligible boards: **11,054 active - 16 local egress = 11,038**;
  `sources/hot.json` lists 71 boards (~65 not local), collected daily; the rest are due weekly
  (existing D1 schedule): `(11,038 - 65) / 7 + 65 = 1,633 board runs/day`, `48,990 starts/month`.
- Measured complete-run average on the 2026-11-22 sweep: 8,836 complete runs took 28.2 h =
  101,520 s → **11.5 s per board** (includes detail fetches). 2026-11-27 was an unusually large
  change day (723,991 changed postings) and is handled by the daily budget guardrail below.

| Service | Free allowance / month | Design bound or expected use | Inside free? |
| --- | --- | --- | --- |
| Lambda requests | 1,000,000 | starts expected `48,990` (cap `≤ 2,000/day × 30 = 60,000`); slices expected ~`14,500` (336k changed/sweep ÷ 100 × 4.3; worst-case under budget ≤ 540,000); + 750 scheduler/compactor → **~64,240 expected** (cap-bound ≤ 600,750) | yes |

| Lambda GB-seconds (512 MB worker) | 400,000 | budget `18,000 board-seconds/day × 0.5 GB × 30 = 270,000`; compactor worst case `720 × 300 s × 0.5 GB = 108,000`; dispatcher `30 × 120 s × 0.5 = 1,800` → **379,800 worst case**; expected worker `48,990 × 11.5 × 0.5 = 281,700` + overhead 15k + compactor ~1.8k ≈ **~299,000** | yes (worst case < 400k) |
| SQS requests | 1,000,000 | sends `48,990 + 14,500 = 63,490` + receives ~63,490 + deletes ~63,490 + long-poll empty receives `3/min × 60 × 24 × 30 = 129,600` → **~320,070** | yes |
| SQS queues | Free tier: 1M requests (no queue charge) | 2 standard queues (work + DLQ), no FIFO | yes |
| DynamoDB | 25 GB, 25 RCU, 25 WCU provisioned | table provisioned **10 RCU / 10 WCU**; storage < 1 GB (11k source items + < 1M dedupe items with 45-day TTL); ≤ ~30k writes/day = 0.35 writes/s average (10 WCU = 864k writes/day) | yes |
| EventBridge Scheduler | 14,000,000 invocations | `30 daily + 720 hourly = 750` | yes |
| Step Functions Standard | 4,000 transitions | `~3 transitions/day × 30 = 90` | yes |
| CloudWatch alarms | 10 alarms | 5 alarms (DLQ depth, worker errors, dispatcher errors, compactor errors, state machine failed) | yes |
| CloudWatch custom metrics | 10 | **0** (built-in Lambda/SQS/DynamoDB/States metrics only) | yes |
| CloudWatch Logs | 5 GB ingest + 5 GB stored | 7-day retention; ~64k invocations × ~1 KB ≈ 64 MB/month + compactor/dispatcher ≈ 5 MB → **< 0.1 GB expected** (cap-bound < 0.7 GB) | yes |
| SNS email | first 1,000 email notifications | subscription confirmation + rare alarm transitions **< 10** | yes |
| SSM Parameter Store | standard parameters free | 4 standard parameters (3 SecureString with AWS-managed key `alias/aws/ssm`, 1 String) | yes |
| Data transfer out | 100 GB aggregated | measured sweeps use 250k–581k HTTP requests/week → ~1.1–2.5M/month; at 10–25 KB average **~11–62 GB** | yes (headroom; lower `daily_worker_seconds_budget` if it climbs) |

Guardrails that make the bound real: this account's Lambda limit is
`ConcurrentExecutions = 10` / `UnreservedConcurrentExecutions = 10`, so **no function reserves
concurrency** (any reserved concurrency would fail at apply). The worker is capped by the SQS event
source mapping `scaling_config.maximum_concurrency = 5` (configurable 2–5, minimum enforced by
AWS); the dispatcher runs once per daily Step Functions execution (Step Functions starts only one),
and the compactor runs from one hourly EventBridge schedule, so both are single by design. The
dispatcher also caps **2,000 boards/day** and **18,000 estimated worker-seconds/day** (EWMA duration
per board from DynamoDB); SQS messages move to the DLQ after 3 receives; every log group has 7-day
retention; no custom metrics; no KMS customer key; no NAT/VPC/EC2/RDS/API Gateway/S3.

Cloudflare R2 (not an AWS charge): Cloudflare's free tier includes 10 GB storage, 1M Class A and
10M Class B operations/month. With only changed postings written to `raw/postings`, observations
of listed postings, run rows, and 35-day expiry on `raw/`/`landing/`, storage is estimated
< 3 GB; worker landing puts/deletes plus compaction/dbt stay well below the operation allowances.

## Alarms and operations

| Alarm | Metric | Threshold |
| --- | --- | --- |
| `tallo-dlq-not-empty` | SQS `ApproximateNumberOfMessagesVisible` (DLQ) | ≥ 1 for 5 min |
| `tallo-worker-errors` | Lambda `Errors` (collector) | ≥ 5 in 5 min |
| `tallo-dispatcher-errors` | Lambda `Errors` (dispatcher) | ≥ 1 in 5 min |
| `tallo-compactor-errors` | Lambda `Errors` (compactor) | ≥ 1 in 5 min |
| `tallo-daily-pipeline-failed` | Step Functions `ExecutionsFailed` | ≥ 1 in 5 min |

All alarms publish to `tallo-alerts` (SNS email). There is no dashboard or custom metric to stay
inside the free allowance. Inspect the DLQ with `aws sqs receive-message`, replay by sending the
message back to the work queue if appropriate, and inspect DynamoDB `RUN#<runId>/META` or the
Tallo `/v1/runs` API for per-board counts.

## Local commands (stage 2)

```sh
pnpm --filter @tallo/aws build          # esbuild bundles -> infra/aws/dist/<fn>/index.mjs
pnpm --filter @tallo/aws test           # unit tests with mocked SQS/DynamoDB/R2
pnpm --filter @tallo/aws e2e            # 3 small boards end-to-end locally
cd infra/aws && terraform fmt -recursive && terraform validate
```
