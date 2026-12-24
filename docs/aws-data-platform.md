# Tallo AWS data platform: reference

See the [deployment guide](../infra/aws/README.md) for the current architecture, cost model
and Mac commands. The AWS pipeline is a supported canary that runs a small daily sample
(EventBridge 08:00 UTC dispatch, ~13 runs/day measured in D1 as runner `aws-lambda`), sized
within AWS free usage so we know it keeps working. It is not the primary path and may become it
later; `schedules_enabled = false` switches it off. The Mac runner and menu-bar app collect
everything. D1 remains the source of truth for the public API. The lake records only AWS
collection evidence; `raw/postings` includes only postings that changed during those runs,
so it is not a full copy of the open catalog. dbt stages postings and observations only
after their terminal run row reaches the lake. Marts stay in R2.

## Discovery at the start of the project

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
  `HostGate` + D1/R2 bindings) but is abandoned (#264) and its code is pending removal;
  `COLLECT_ENABLED = "0"` in `apps/api/wrangler.json`, with its cron deployed but gated off. The
  AWS stack is a supported canary running a daily sample on EventBridge Scheduler (08:00 UTC
  dispatch, ~13 runs/day as runner `aws-lambda`); `schedules_enabled` switches it off
  (`infra/aws/README.md`).
- **The existing load path** is the ingest protocol in `apps/api/src/ingest.ts`:
  `POST /v1/runs` → `POST /v1/runs/:id/diff` or `/diff-or-finish` → `POST /v1/runs/:id/jobs`
  (batches ≤ 200; `jobsBatchSchema` in `packages/contracts/src/ingest.ts`; the engine sends 100)
  + `PUT /v1/blobs/jd/:hash` → `PUT /v1/runs/:id/raw` → `POST /v1/runs/:id/finalize`.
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
- **Freshness at discovery**: 0 of 11,054 active boards have a complete run within 14 days
  (`complete_14d = 0`; newest complete run is 2026-11-29 09:25:06 UTC). Postings hide after 14 days
  without a listing, so the catalog was effectively hidden from search at discovery.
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

## Storage contracts

### DynamoDB single-table schema (`tallo-pipeline`, provisioned)

| Item | PK | SK | Key attributes |
| --- | --- | --- | --- |
| Source state / cursor | `SOURCE#<sourceId>` | `STATE` | platform, key, lastRunId, activeRunId, activePlanKey, activeOffset, lastStatus, lastCompleteAt, failureCount, ewmaDurationS, ewmaRequests, claimUntil, queuedRunId, lastError |
| Run ledger | `RUN#<runId>` | `META` | sourceId, platform, runDate, startedAt, finishedAt, durationMs, outcome, requests, listed, changed, slices, issues, ttl |
| Dedupe key | `DEDUPE#<sourceId>` | `<postingId>` | sourceHash, dedupeKey, jdHash, firstSeenAt, ttl (45 d) |
| Host gate | `HOST#<podKey>` | `GATE` | nextFreeAt |
| Daily dispatch | `DAY#<YYYY-MM-DD>` | `DISPATCH` | due, selected, enqueued, skipped, budgetExhausted, createdAt, ttl |

No GSIs: all runtime lookups are keyed by PK/SK; dbt marts read the Parquet run ledger instead of
scanning DynamoDB. 10 RCU / 10 WCU provisioned, TTL enabled, AWS-owned encryption.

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
- Compaction: daily Lambda lists pending objects under `landing/`, groups keys by
  `(dataset, platform, date)`, reads new NDJSON + existing `part-00000.parquet` (`hyparquet`),
  writes merged Parquet with `hyparquet-writer` (overwrite `part-00000.parquet`), then deletes
  processed landing objects. At-least-once safe: dbt dedupes postings by `(source_id, posting_id,
  collected_at, source_hash)` and observations by `(run_id, source_id, posting_id)`.
- R2 lifecycle: expire `raw/` and `landing/` after 35 days, `work/` after 1 day. dbt lookback 28
  days fits.
