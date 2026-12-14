# AWS data platform for Tallo — design

Status: **stage 1** (design + Terraform skeleton + read-only plan, nothing applied). Branch
`improve/aws-data-platform`. Implementation, R2 bucket/token setup and the first apply are stage 2,
after coordinator review.

The architecture diagram, Terraform layout, one-time manual setup and the full cost arithmetic live
in [`infra/aws/README.md`](../infra/aws/README.md). This file records what we found, the decisions
behind the design, the data contracts, and what remains for the API.

## 1. Discovery: how collection runs today

**Code shape** (`CLAUDE.md`, `docs/architecture.md`):

- `sources/*.json`: 32 platform files + `hot.json` (71 hot board ids), 748 KB total; source id is
  `platform:key`. `apps/runner/src/sources.ts` validates them.
- `packages/platforms`: one folder per ATS with `list`, optional `detail`, pure `map`,
  `fingerprint`, `validate` and a version. Registered once in `packages/platforms/src/index.ts`.
  `@tallo/http` (`ky` + `p-queue`) does allowlisted, retried, size-capped HTTP with per-host
  concurrency/interval policies in `packages/collect/src/policy.ts`.
- `packages/collect/src/engine.ts` is the shared collector: `begin` (start run, list, fingerprint,
  diff) → `advance` (detail + map + prepare changed postings, upload descriptions, apply jobs, slices)
  → `complete` (raw pack, finalize/closure). It talks to an `Ingest` interface with an in-memory
  `Scratch` store.
- `apps/runner`: Mac CLI (`tallo sync`, `tallo sweep`, `tallo verify`, ...). It calls the Tallo
  ingest API at `TALLO_API_URL` with `TALLO_INGEST_TOKEN`; `apps/runner/src/api.ts` is the HTTP
  `Ingest` client. `.github/workflows/sweep.yml` is a manual sharded sync workflow.
- Cloud collector already exists in `apps/api/src/collect.ts` (Cloudflare Queues + Durable Object
  `HostGate` + D1/R2 bindings) but is off: `COLLECT_ENABLED = "0"` in
  `apps/api/wrangler.json`; nothing is scheduled. `docs/PROGRESS.md` lists the rollout as
  credits-gated.
- **The existing load path** is the ingest protocol in `apps/api/src/ingest.ts`:
  `POST /v1/runs` → `POST /v1/runs/:id/diff` or `/diff-or-finish` → `POST /v1/runs/:id/jobs`
  (batches ≤ 200) + `PUT /v1/blobs/jd/:hash` → `PUT /v1/runs/:id/raw` → `POST /v1/runs/:id/finalize`.
  The server runs `packages/db/src/ingest.ts` (`startRun`, `diff`, `diffOrFinish`, `applyJobs`,
  `finalize`) against D1, keeps descriptions in R2 `jd/<sha256>` and raw packs in
  `raw/<source>/<run>.ndjson.gz`. Closure only from complete listings and after 2 consecutive
  complete absences; failed/partial runs never close. The protocol is idempotent on `runId`; one
  running run per source (409 busy).
- `GET /v1/sources` (ingest token) returns every D1 source with its scheduling state
  (`nextDueAt`, `tier`, `status`, `params`, ...), and `GET /v1/runs` returns run history.

**Read-only D1 state on 2026-12-14** (queried through `wrangler d1 execute tallo --remote`, no writes):

- `sources`: 11,120 rows; 11,054 active, 66 dead, 32 platforms, 16 with `params.egress = "local"`;
  DB size 2,671.70 MB.
- All-time runs: 40,282 (38,136 complete, 2,146 partial); 1,118,851 requests; 592,712 added,
  1,241,754 changed, 178,829 closed.
- **Freshness now**: 0 of 11,054 active boards have a complete run within 14 days
  (`complete_14d = 0`; newest complete run is 2026-11-29 09:25:06 UTC). Postings hide after 14 days
  without a listing, so the catalog is currently effectively hidden/stale from search.
- **What the last run on 2026-11-29 did** (UTC, runner `Nandans-MacBook-Air.local`): three boards
  at 09:25 UTC, all complete:
  - `greenhouse:scaleai`: 1 request, 158 seen, 0 added, 1 changed, 11 closed
  - `ashby:notion`: 1 request, 174 seen, 0 added, 0 changed, 2 closed
  - `lever:zoox`: 1 request, 246 seen, 0 added, 0 changed, 7 closed
  - Total 3 requests, 578 seen, 0 added, 1 changed, 20 closed. That was the newest collection run
    recorded; it was not a full sweep.
- The last full-sized sweeps: 2026-11-27 (11,144 runs, 580,681 requests, 1,014,692 seen, 723,991
  changed, 221,080 added, 32,529 closed) and 2026-11-22 (9,204 runs, 249,944 requests, 1,297,120
  seen, 336,100 changed, 21,072 added). Complete-run average on Nov 22: 8,836 runs / 28.2 h =
  **11.5 s per board** (used in the cost section).

## 2. Decisions

1. **Reuse Tallo's engine and existing ingest API; do not build a second collector or touch D1
   schema.** Each AWS worker invocation drives `begin`/`advance`/`complete` with an HTTP
   `Ingest` adapter that speaks the same protocol as `apps/runner/src/api.ts`. D1 remains the
   source of truth for the public API and keeps its FTS, dedupe, closure and freshness rules.
2. **New isolated R2 bucket `tallo-data-lake`** (S3 API with an R2 token). Existing
   `tallo-blobs` and Cloudflare Workers/D1 production resources are not modified. Terraform
   state is also in R2 (`tallo-terraform-state`) through the S3 backend.
3. **One SQS message = one board start or slice continuation**, matching the proven
   `CollectMessage` protocol in `apps/api/src/collect.ts`. Sharding/fan-out is the queue plus
   `SendMessageBatch` (10 messages per API call); at 49k starts/month this stays far below the
   1M-request free tier and keeps retry/idempotency simple. Dispatcher enqueues a board-granular
   work list rather than packed multi-board batches so one slow board cannot time out a whole shard.
4. **Step Functions Standard orchestrates only the daily dispatch** (Dispatch task with retry,
   Catch → SNS publish → Fail). One successful day is ~3 transitions (≈90/month vs 4,000 free).
   Polling the queue from Step Functions would add transitions and state; collection completion is
   observed through DynamoDB run ledger and alarms, and dbt runs on its own schedule.
5. **DynamoDB provisioned mode, not on-demand.** AWS documentation confirms the Always Free 25
   RCU / 25 WCU / 25 GB allowance applies to provisioned Standard tables; on-demand is billed per
   request. One table `tallo-pipeline` with 10 RCU / 10 WCU (configurable up to 25) holds all item
   types, so total provisioned capacity stays inside 25/25.
6. **Landing NDJSON → hourly compaction → partitioned Parquet.** Worker Lambda writes gzipped
   NDJSON evidence to `landing/`, never thousands of tiny Parquet files per board. The compactor
   merges landing rows with the existing `(dataset, platform, date)` part and overwrites one
   Parquet object per group. This keeps dbt's DuckDB scans to ~3 datasets × active platforms ×
   lookback days files.
7. **Marts stay in R2.** The repo's existing load path is the per-run ingest protocol, which the
   worker already uses to keep D1/API fresh. There is no bulk mart → D1 loader in the repo, and
   inventing one would duplicate closure/dedupe/FTS logic. What the API would need is listed in §8.
8. **Local-egress boards stay on the Mac.** The dispatcher excludes `params.egress === "local"`
   (16 boards, same rule as the existing cloud collector). Those need `tallo sync --local-egress`
   or a separate Mac step; this is recorded as a residual gap, not silently collected from AWS.

## 3. Components

### EventBridge Scheduler and Step Functions

- Daily schedule `tallo-daily-dispatch`, `cron(0 8 * * ? *)` UTC → universal target
  `arn:aws:scheduler:::aws-sdk:sfn:startExecution` on `tallo-daily-pipeline` (Standard).
- Hourly schedule `tallo-hourly-compaction`, `cron(5 * * * ? *)` UTC → templated Lambda target
  `tallo-lake-compactor`.
- IAM roles are scoped to one action and resource with `aws:SourceAccount` trust conditions.
- State machine definition: `Dispatch` Lambda task (retry on Lambda service exceptions, Catch
  `States.ALL` → `NotifyFailure` SNS publish → `Failed`); success ends at `Succeeded`.
  Execution history is the daily audit log; CloudWatch logging is off to avoid log charges.

### Dispatcher Lambda (one per daily Step Functions execution, 512 MB, 120 s)

- Reads `GET /v1/sources` with the ingest token from SSM `/tallo/ingest-token`.
- Due filter: `status === "active"`, not `params.egress === "local"`, `nextDueAt <= now`;
  sorted by `nextDueAt` ascending (oldest first).
- Selects boards while `selected < MAX_BOARDS_PER_RUN (2000)` and cumulative estimated runtime
  `< DAILY_WORKER_SECONDS_BUDGET (18000 s)`. Estimated runtime = EWMA of finished worker seconds
  from the source's DynamoDB state (default 15 s) × 1.25 safety factor.
- Claims each selected board with a conditional DynamoDB update on `SOURCE#<id>/STATE`
  (`claimUntil` absent/expired → now + 24 h, `queuedRunId`), then `SendMessageBatch` (10/call) of
  `{kind:"start", runId, runDate, source}`; deterministic `runId = "aws-" + date + "-" + sha256(sourceId + date).slice(0,24)`
  so a retried dispatch is idempotent in the API.
- Writes `DAY#<YYYY-MM-DD>/DISPATCH` with counts (`due`, `selected`, `skipped`, `budgetExhausted`,
  `enqueued`), and logs one JSON summary line.
- Handles API errors by failing the Lambda so Step Functions retries/Catches; partial claim state is
  safe because claims expire and the same runId is reused within the day.

### Worker Lambda (SQS ESM max concurrency 5, 512 MB, 900 s, SQS batch size 1)

Message shape:

```ts
type WorkMessage =
  | { kind: "start"; runId: string; runDate: string; source: SourceConfig }
  | { kind: "slice"; runId: string; runDate: string; sourceId: string;
      progress: Progress }; // Progress from @tallo/collect
```

- SSM reads `/tallo/ingest-token` and the R2 parameters once per cold start; AWS SDK v3 clients
  for SQS, DynamoDB, S3 (R2 endpoint `https://<account>.r2.cloudflarestorage.com`, path-style,
  region `auto`).
- Engine options:
  - `ingest`: HTTP adapter equivalent to `apps/runner/src/api.ts` (`startRun`, `diff`,
    `diffOrFinish`, `applyJobs`, `putJd`, `putRaw`, `finalize`), wrapped to record evidence and
    update DynamoDB ledger/state. If `startRun` returns 409 busy, ack and defer (`deferBusy`
    equivalent: mark `lastStatus:"busy"`, next retry next day).
  - `scratch`: R2 `work/<runId>/plan.json` and `work/<runId>/raw-<offset>.ndjson.gz` (same keys
    and helpers as the Cloudflare collector). Deleted after complete.
  - `limiter`: `gatedLimiter(createHostLimiter({ hostKey: podKey, perHostConcurrency: policyForHost(h).concurrency }), policyForHost(h).gapMs, batchedGate(dynamoReserve, { count: 8 }))`.
    `dynamoReserve` implements the Durable Object `reserveSlot` semantics with `GetItem` +
    conditional `UpdateItem` on `HOST#<podKey>/GATE` (retry on conflict), so gaps are shared
    across concurrent Lambda invocations. Gap 0 platforms skip DynamoDB entirely.
  - `now`, `fetch` injectable for tests; `maxResponseBytes` 16 MiB (same as existing Worker).
  - **Evidence hook**: one small additive optional callback in `packages/collect`'s `advance`
    (e.g., `onPrepared(entries: { posting: RawPosting; hash: string; facts: JobFacts }[])`) so the
    worker receives every changed posting's lossless raw JSON + facts without decoding the
    size-capped raw pack. Existing callers and tests are unaffected. Observations come from the
    `diff`/`diffOrFinish` wrapper (all listed `{id, hash}` rows); run rows from the handler outcome.
- Slicing: stop before a posting when `postings >= 100` or wall time `>= 480 s`. If postings
  remain, save plan to R2 and send a `slice` continuation message to the same queue, then ack the
  original. This keeps invocations bounded well below the 900 s Lambda timeout and 960 s SQS
  visibility timeout. A thrown error fails the message; SQS retries up to 3 times then DLQ.
- On final slice: `complete` calls finalize, then the handler writes the `runs` evidence row,
  updates `RUN#<runId>/META` (status/outcome/requests/listed/changed/issues/durations) and
  `SOURCE#<id>/STATE` (last run, EWMA duration/requests, cursor cleared).
- Every invocation flushes buffered landing objects:
  - `landing/date=<YYYY-MM-DD>/platform=<platform>/postings/<runId>-<offset>.ndjson.gz` (changed
    full postings + facts; skipped if duplicate source hash per DynamoDB dedupe)
  - `landing/date=<...>/platform=<platform>/observations/<runId>.ndjson.gz` (listed id+hash rows)
  - `landing/date=<...>/runs/<runId>.ndjson.gz` (run ledger row)
- DynamoDB writes:
  - `DEDUPE#<sourceId>/<postingId>`: `sourceHash`, `dedupeKey`, `jdHash`, `firstSeenAt`,
    `ttl = now + 45 days` — idempotent lake writes and an independent recent-changes index; TTL
    deletion does not consume WCU.
  - `SOURCE#<id>/STATE` and `RUN#<runId>/META` as above; `RUN` items carry a 90-day `ttl`.
  - `HOST#<podKey>/GATE` `nextFreeAt`.

### DynamoDB single-table schema (`tallo-pipeline`, provisioned)

| Item | PK | SK | Key attributes |
| --- | --- | --- | --- |
| Source state / cursor | `SOURCE#<sourceId>` | `STATE` | platform, key, lastRunId, activeRunId, activePlanKey, activeOffset, lastStatus, lastCompleteAt, failureCount, ewmaDurationS, ewmaRequests, claimUntil, queuedRunId, lastError |
| Run ledger | `RUN#<runId>` | `META` | sourceId, platform, runDate, startedAt, finishedAt, durationMs, outcome, requests, listed, changed, slices, issues, ttl |
| Dedupe key | `DEDUPE#<sourceId>` | `<postingId>` | sourceHash, dedupeKey, jdHash, firstSeenAt, ttl (45 d) |
| Host gate | `HOST#<podKey>` | `GATE` | nextFreeAt |
| Daily dispatch | `DAY#<YYYY-MM-DD>` | `DISPATCH` | due, selected, enqueued, skipped, budgetExhausted, createdAt, ttl |

No GSIs: all runtime lookups are keyed by PK/SK; dbt marts read the Parquet run ledger instead of
scanning DynamoDB. 10 RCU / 10 WCU provisioned, TTL enabled, AWS-managed encryption.

### R2 lake contracts

Bucket `tallo-data-lake`:

```
landing/date=YYYY-MM-DD/platform=<platform>/{postings,observations,runs}/*.ndjson.gz
raw/postings/platform=<platform>/date=YYYY-MM-DD/part-00000.parquet
raw/observations/platform=<platform>/date=YYYY-MM-DD/part-00000.parquet
raw/runs/platform=<platform>/date=YYYY-MM-DD/part-00000.parquet
work/<runId>/{plan.json,raw-<offset>.ndjson.gz}
marts/postings_current/part-00000.parquet
marts/employer_activity/part-00000.parquet
marts/platform_freshness/part-00000.parquet
```

Raw Parquet rows carry `platform` and `date` (`YYYY-MM-DD` string) as ordinary columns in
addition to the hive-style path; timestamps are UTC epoch seconds (`BIGINT`) and are converted
with `to_timestamp()` in dbt. This keeps the Node compactor independent of Parquet timestamp
types and makes DuckDB reads with `hive_partitioning=false` deterministic.
- **`raw/postings`** (changed/new postings only): `platform, date, source_id, source_key, company,
  posting_id, run_id, collected_at, source_hash, dedupe_key, jd_hash, title, url, apply_url,
  location_text, city, region, country_code, work_mode, department, team, employment_type,
  requisition_id, posted_at, source_updated_at, expires_at, excerpt, jd_bytes, facts_json,
  raw_posting_json`. `raw_posting_json` is the lossless `{id, listing, detail}` source payload;
  `facts_json` is Tallo's prepared facts (all locations, pay components, experience, extras).
- **`raw/observations`**: `platform, date, source_id, posting_id, source_hash, run_id, observed_at`
  (one row per listed posting per run; the set-difference evidence for closure/freshness).
- **`raw/runs`**: `platform, date, source_id, company, run_id, started_at, finished_at,
  duration_ms, outcome, listing_complete, details_complete, not_modified, board_not_found, requests,
  listed, changed, closed, reopened, issues_json`.
- Compaction: hourly Lambda lists `landing/` for today and yesterday, groups keys by
  `(dataset, platform, date)`, reads new NDJSON + existing `part-00000.parquet` (`hyparquet`),
  writes merged Parquet with `hyparquet-writer` (overwrite `part-00000.parquet`), then deletes
  processed landing objects. At-least-once safe: dbt dedupes postings by `(source_id, posting_id,
  collected_at, source_hash)` and observations by `(run_id, source_id, posting_id)`.
- R2 lifecycle: expire `raw/` and `landing/` after 35 days, `work/` after 1 day. dbt lookback 28
  days fits.

### Transform: dbt-duckdb in GitHub Actions

Project at `transform/` (stage 2), Python requirements pinned to a dbt-duckdb release that supports
DuckDB `httpfs` and R2 S3 settings. `profiles.yml` reads `R2_ENDPOINT`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` from env; no credentials in the repo.
Workflow `.github/workflows/data-transform.yml` runs daily at 12:00 UTC (after the 08:00 UTC
dispatch and hourly compactions) and on `workflow_dispatch` (inputs: `lookback_days`,
`full_refresh`).

Models (DuckDB SQL, staging views → intermediate tables → marts):

| Layer | Model | Grain / purpose |
| --- | --- | --- |
| staging | `stg_postings` | typed `raw/postings` rows, latest row per `(source_id, posting_id, collected_at, source_hash)`, `try_cast` timestamps/country codes, parse `facts_json` |
| staging | `stg_observations` | deduped listing membership rows |
| staging | `stg_runs` | typed run ledger rows with complete/partial flags |
| intermediate | `int_latest_postings` | latest raw record per `(source_id, posting_id)` using `row_number() over (partition ... order by collected_at desc)` |
| intermediate | `int_posting_presence` | latest observation + latest complete runs per source; derives open/closed/absent_runs using Tallo's 2-complete-absences rule and excludes incomplete runs |
| intermediate | `int_source_freshness` | latest complete listing time, 7/14-day stale bands per source |
| intermediate | `int_locations` | location text/city/region/country normalization and US sanity fields without inventing facts |
| mart | `postings_current` | one row per open posting: `posting_uid`, `platform`, `company`, `title`, `location_text`, `city`, `region`, `country_code`, `work_mode`, `employment_type`, `posted_at`, `first_seen_at`, `last_seen_at`, `dedupe_key`, `jd_hash`, `source_id`, `posting_id` |
| mart | `employer_activity` | `company`, `platform`: open postings, new in 7 d, closed in 7 d, boards tracked, boards listed in 7 d, last listed time |
| mart | `platform_freshness` | `platform`: boards total, listed in 24 h / 7 d / 14 d, stale (>7 d), hidden (>14 d), open postings, runs 7 d, complete/partial rates, last complete at, median/p90 run seconds |

dbt tests:

- `postings_current`: `unique` + `not_null` on `posting_uid`; `not_null` on `source_id`,
  `posting_id`, `platform`, `company`, `title`, `first_seen_at`;
  `accepted_values` for `work_mode` (remote/hybrid/onsite/null-handled) and a seed/list of the 32
  platforms.
- `platform_freshness`: `not_null`/`unique` platform; freshness assertion (singular test: at
  least one platform and ≥ 90% of active cloud platforms have a complete run in the last 26 hours
  after the catch-up window; warning severity during the first 7 days).
- Custom singular tests: `assert_no_future_posted_dates.sql` (no `posted_at > collected_at + 1
  day`, nor beyond the as-of date + 1 day), `assert_us_location_sanity.sql` (every row with
  `country_code = 'US'` has non-empty location text, city and region are non-empty when present;
  every non-null `country_code` is two uppercase letters; source-stated region names such as
  "Califonia" are not rewritten), `assert_observations_reconcile.sql` (no observation rows
  referencing missing run ids), `assert_platform_freshness.sql` (every platform seen in the lake
  has a board listed within 7 days).
- Sort order: models build into DuckDB tables in CI workspace; after `dbt test` a dbt macro
  `publish_marts` runs DuckDB `COPY (SELECT * FROM mart) TO 's3://<bucket>/marts/<mart>/part-00000.parquet' (FORMAT PARQUET, COMPRESSION ZSTD, OVERWRITE_OR_IGNORE true)`
  and writes `marts/manifest.json` (build timestamp, row counts, schema hash, dbt invocation id).

### Terraform and CI plan

- Root `infra/aws/` + modules `sqs`, `dynamodb`, `lambda`, `workflow`, `alarms`,
  `github-oidc`; default tags `project=tallo`, `managed_by=terraform`,
  `component=aws-data-platform`; outputs listed in `outputs.tf`.
- **No reserved concurrency**: the account limit is `ConcurrentExecutions = 10` /
  `UnreservedConcurrentExecutions = 10`, so a `reserved_concurrent_executions` attribute fails at
  apply. The worker is capped by the SQS event source mapping
  `scaling_config.maximum_concurrency = 5` (variable validated 2–5; AWS minimum is 2); the
  dispatcher runs once per daily Step Functions execution and the compactor from one hourly
  EventBridge schedule, so both are single by design.
- `terraform init -backend=false` works for validation before R2 state exists.
- CI workflow `.github/workflows/terraform-plan.yml`: fmt check + validate always; when repository
  variable `AWS_PLAN_ROLE_ARN` is set, assumes the read-only OIDC role and runs `terraform plan`
  against the R2 backend with `R2_*` repository secrets, `-lock=false`. No apply step and the role
  has only `ReadOnlyAccess`. Locally, `AWS_PROFILE=nandan terraform plan` is read-only.

### Security

- No secrets in repo or Terraform state: R2 token and ingest token are SSM SecureString
  parameters read at runtime by IAM-scoped Lambdas; GitHub Actions uses repository secrets for R2
  and OIDC (no long-lived AWS keys) for plan.
- Lambdas have least-privilege inline policies scoped to the table, queue, SNS topic, and named
  SSM parameters; no VPC, no NAT, no S3 IAM permissions (R2 authenticates with its own token).
- R2 token scope: Object Read & Write, restricted to `tallo-data-lake` and
  `tallo-terraform-state`.
- SQS uses SSE-SQS (free), DynamoDB and SNS use AWS-managed keys; no KMS customer-managed key.

## 4. What the existing D1/API load path does and does not do for marts

The repo **does** have a production load path into D1/API — the ingest protocol in
`apps/api/src/ingest.ts` + `packages/db/src/ingest.ts` — and this design uses it directly for every
collection run, so the public API becomes fresh again without changing the API deployment.

The repo does **not** have a bulk mart → D1 loader. Marts are written to R2 only. If Tallo later
wants D1/API to be rebuilt or reconciled from marts alone, the API would need:

1. A batch endpoint (or CLI) that accepts normalized `JobFacts` + JD blobs + per-source run
   manifests (`seenIds`, completeness flags) and calls the same `applyJobs`/`finalize` functions
   with idempotency keys, or an admin bulk-import that writes `jobs`, FTS and dedupe groups in D1
   batches under the D1 100-parameter/transaction limits.
2. A way to surface mart-derived analytics (employer activity, platform freshness) in the API/status
   page without scanning D1 (new small tables or read-through R2 signed URLs); currently
   `site_stats` comes from D1 queries and would not read R2 marts.
3. A closure contract for mart publication: marts must carry `listing_complete`,
   `details_complete`, per-run `seenIds` and platform versions so re-publication cannot close jobs
   from an incomplete run. (The worker's ingest calls already satisfy this today.)

## 5. Stages and tests

**Stage 1 (this commit):** design doc; Terraform skeleton (35 resources planned, 0 applied, plan
run with `AWS_PROFILE=nandan` in `us-east-2`); CI plan workflow; README with mermaid diagram and
cost arithmetic. No R2 bucket, no SSM parameter, no SNS subscription, no AWS resource created or
changed.

**Stage 2 (in progress on this branch):**

- Done: Terraform fix for the 10-concurrent-execution account limit (no reserved concurrency;
  worker ESM `scaling_config.maximum_concurrency = 5`; dispatcher/compactor single by schedule
  design); R2 buckets `tallo-data-lake` and `tallo-terraform-state` created with wrangler (no
  other Cloudflare changes); dbt project scaffolded in `transform/` with 10 models (3 staging,
  4 intermediate, 3 marts), 1 seed (`platforms`, 32 rows), 57 data tests and 4 singular tests.
  `transform/scripts/test_local.sh` generates a deterministic local Parquet fixture (3 sources,
  9 runs, 14 posting rows, 17 observations) and passes: 10/10 models, 57/57 tests, marts + manifest
  published locally (postings_current=6, employer_activity=3, platform_freshness=3). CI runs the
  same fixture job; `.github/workflows/data-transform.yml` is the scheduled prod dbt workflow.
- Done: `apps/aws` implemented (dispatcher, worker, compactor, HTTP ingest adapter, evidence
  buffer, DynamoDB/R2 clients, SSM config, esbuild bundles) plus the additive
  `packages/collect` `onPrepared` evidence hook; unit tests (12) cover dispatch
  selection/budget/claims/failure release, worker complete/slice/busy/local-egress paths, host gate
  reserve, Parquet roundtrip and compactor merge/dedupe; local live end-to-end against 3 small
  boards (`lever:Farcast`, `greenhouse:aircapture`, `ashby:42dot`): 3/3 complete, 129
  seen/changed, 3 requests, 4.46 s, compaction wrote 9 Parquet files / 261 rows; dbt then built
  all 10 models, passed all 57 data tests (68 build nodes) and published marts locally
  (postings_current 129, employer_activity 3, platform_freshness 3).
- Pending: the other three SSM parameters (`/tallo/ingest-token`, `/tallo/r2/access-key-id`,
  `/tallo/r2/secret-access-key`) do not exist yet (only `/tallo/r2/account-id` was set), so the
  R2 backend switch, AWS apply, deploy, production dbt run and manual 20-board AWS dispatch wait on
  Nandan's R2 token.

**Remaining stage 2 steps after the parameters exist:**

3. Apply Terraform only after the coordinator approves and Nandan has set the SSM parameters;
   confirm the SNS subscription.
4. Manual first run with a small board subset via a test message (or `max_boards_per_run`
   override) before enabling the daily schedule; verify D1 counts move, `/status` freshness
   changes from 0% to fresh, and R2 raw + marts exist.
5. Publish PR, wait for CI, report numbers and any remaining gaps.

**Stage 3 (if time):** run the real backfill catch-up (2,000 boards/day budget), monitor alarms
and cost usage, and report mart row counts/freshness.

## 6. Risks and open items for review

- **Needs Nandan (dashboard/admin):** R2 API token creation (dashboard steps in
  `infra/aws/README.md`), SSM SecureString values for R2 + Tallo ingest token, SNS email
  confirmation, GitHub secrets/variable after apply. None of these were read or created in stage 1.
- **Marts vs D1 publication:** recommended plan keeps marts in R2 and updates D1 through the
  existing ingest protocol from the worker; the gap report in §4 lists what a mart loader would
  need. If the coordinator wants marts to be the D1 publisher, that is additional API work.
- **Local egress:** 16 boards cannot be collected from AWS (same as the existing cloud collector);
  they remain a Mac `tallo sync --local-egress` responsibility.
- **Free-tier data transfer and heavy catch-up days:** the first catch-up after a stale month has
  more changed postings than steady state. The daily worker-seconds budget (18,000 s at 512 MB =
  270k GB-s/month hard guardrail), 2,000-board cap, SQS ESM `maximum_concurrency = 5` (no
  reserved concurrency: this account allows only 10 concurrent executions), and hourly 300 s
  compactor bound stay under 400k GB-s even in the worst arithmetic case (379.8k); data transfer estimate
  (11–62 GB) is based on request counts and needs monitoring in the first week.
- **SQS request count with Lambda ESM batch size 1:** expected ~320k/month, well under 1M; if the
  slice count on heavy weeks grows, batch size or slice size can be tuned before the limit.
