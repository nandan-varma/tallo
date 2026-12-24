# Architecture

## Goals and non-goals (v1)

Public, read-only job search over ~11k company boards (the database stores what they state; the reader judges fit),
collected by the Mac runner and menu-bar app today, with GitHub Actions sweeps, an AWS canary and a supported
Cloudflare cloud collector sharing the same engine and ingest protocol; the cloud collector is currently switched off
(`COLLECT_ENABLED=0`). The web offers search on the home page; each result links to the employer's application.
Not planned: accounts, any per-person data, AI in the product, SEO work, vector search, closed-job history. See
`decisions.md` D15.

## Boundaries

1. **Source evidence**: what a source returned (fetched and mapped during the run; not stored).
2. **Catalog**: normalized jobs with what each source stated. Lean rows in D1.
3. **Read surface**: the API's job reads and the web search pages, both over the catalog only.

Package boundaries are not deployment boundaries: one Worker serves the API, one serves the web UI.

## Collection

A _source_ is one configured board (`platform:key`). A _platform_ module implements:
- `list(source, ctx)`: stream listing rows, returns `{complete, emptyIsAuthoritative}`.
- `detail?(source, posting, ctx)`: extra per-posting payload (e.g. SmartRecruiters job ad sections, Workday description).
  Only called for postings whose fingerprint changed, so daily runs stay cheap.
- `fingerprint?(listing)`: the part of a listing that signals a real change (Workday drops "Posted 3 days ago").
- `map(raw, source)`: pure conversion to `MappedJob`.

The collector holds what a source returns in `RawPosting {id, listing, detail}` while mapping it to catalog facts;
no raw source payloads are stored after the run. Raw packs were removed (#373): the API has no raw upload route, and
the unused `runs.raw_key`/`runs.raw_uploaded` columns and `runs_pack_idx` were dropped in migration 0030 (#386). Only
descriptions are stored, gzip in R2 (`jd/<sha256>`). `tallo verify <source>` dry-runs a source and lists fields
`map` never reads; every platform lists its ignored fields in `IGNORED_FIELDS` with a reason.

`packages/http` is the only network code: https only, host allowlist per platform, private-address block,
redirect re-checks, response size caps, retries with `Retry-After`, per-host concurrency/interval.

### Platform notes

- **Greenhouse**: one list call (`?content=true&pay_transparency=true`) returns every job with content and pay
  ranges; application questions/compliance are not kept, so there is no detail call.
- **Lever / Ashby**: the list call is complete (descriptions, pay when published). Ashby unlisted rows are dropped.
- **SmartRecruiters**: paged list (100) plus per-posting detail for the job ad sections.
- **Workday**: every query is capped at 2,000 results. The collector splits capped slices by facet
  (state, job family, ...) recursively and dedupes by `externalPath`. A slice that cannot be split reports
  `complete: false`, which blocks closure. `jobPostingInfo.remoteType` maps exact work-mode labels; the stated
  label stays in extras.
- **Microsoft / Starbucks**: listing completes only if paced to the measured quota; see `docs/platforms.md`.
  Microsoft's search is a windowed quota (≈1 request then 60–120 s recovery observed 2026-12-24; pace
  measurement in flight).
- **Accepted collection limits (D27)**: Qualcomm's search host throttles before a full listing (#366), and iCIMS
  boards fail while its provider outage lasts (since 2026-12-17, #365). Incomplete listings never close postings.

## Where collection runs

Collection runs on the Mac (`tallo sync`, and `tallo sweep` from the menu-bar app) with `packages/collect`,
writing through the HTTP ingest protocol below; the Mac collects everything and is the primary path. GitHub
Actions (`sweep.yml`, started by hand) runs sharded `tallo sync` jobs and skips `egress: local` boards. The
[AWS sample pipeline](../infra/aws/README.md) is a supported canary that runs a small daily sample (EventBridge
08:00 UTC dispatch, up to 20 due boards, ~13 runs/day measured in D1 as runner `aws-lambda`), sized within AWS
free usage so we know it keeps working. It is not the primary path and may become it later; `schedules_enabled`
switches it off (`infra/aws/README.md`). All four runner paths were proven against the released API on 2026-12-24. The
Cloudflare cloud collector in `apps/api/src/collect.ts` is supported and tested but switched off by default
(`COLLECT_ENABLED=0`); its `*/5` cron is deployed only while the switch is on. The Mac runner and the AWS worker
share one ingest client (`packages/collect/src/ingest-http.ts`) for the same requests, retries, timeouts and
Retry-After handling.
- **Schedule (D1)**: `sources.next_due_at` (epoch seconds) and `sources.tier` (`hot`, `normal`, `rare`). Every active
  board is collected daily (`normal`, `hot`, and legacy stored `rare` rows all have the one-day interval). Boards in
  `sources/hot.json` keep the `hot` label (status grouping; a board that becomes hot is made due now on registration).
  A seen-dead board waits 30 days. A failed or partial run backs off 1h, 3h, 6h, then 24h for each further failure in a
  row (`sources.failure_count`; a complete run resets it), so a transient failure does not cost a day and a board that
  always fails costs one request a day. A board that has never listed anything waits 30 days after ten failures, and
  stays active. The policy is one pure function (`packages/contracts/src/schedule.ts`).
- **Mac sweep lanes and budget**: `tallo sweep` runs one lane per platform group (every registered platform in one
  lane) with adaptive per-host limits; Workday defaults (concurrency 8, perHost 2, 250 ms gap, 8 req/s lane cap)
  must not be raised (a 6×16 run drew a Cloudflare challenge from `wd3`). Microsoft and Starbucks listings complete
  only if paced to the measured quota; see `docs/platforms.md`. A board has a 90-minute wall-clock budget
  including listing; a budget partial that applied at least one posting with a complete listing finalizes
  `progressed` and continues at once (max 12 per sweep), and the API accepts `progressed` only within 7 days of
  the last complete run (`SCHEDULE.continueWindow`). Details and control commands: `docs/runbook.md`.
- **Claim (Cloudflare collector, supported and off by default; cron every 5 minutes, deployed only while COLLECT_ENABLED is `"1"`)**: one statement moves up to `COLLECT_BATCH` (default 40) due boards' `next_due_at`
  forward by a 30-minute lease and returns them. Each becomes one `start` message on the queue `tallo-collect`. Two
  claimers never get the same board. A crashed collector frees its boards when the lease ends. While the switch is off
  the deployment has no five-minute trigger, and even a scheduled tick returns before reading any D1, R2, Queue or
  Durable Object binding. Boards with `params.egress: "local"` are never claimed, by the cron
  or by name: they need the Mac's egress (see the runbook, "Boards that need the Mac's egress").
- **Queue consumer (Cloudflare collector, supported and off by default)**: one board per invocation (`max_batch_size` 1, `max_concurrency` 8, `max_retries` 2, then the
  dead-letter queue `tallo-collect-dlq`). It calls the same engine as the runner (`begin`, `advance`, `complete` in
  `packages/collect/src/engine.ts`) with the D1 and R2 bindings instead of HTTP.
- **Slices**: a board's detail work is cut into slices of at most 100 postings and 800 subrequests (wall time 5 minutes).
  A slice that stops early puts a `slice` message back on the queue with its progress (offset, counters).
  The plan (listing and diff) lives in R2 under `work/<run>/` only for runs that continue past one
  slice; a run that finishes in its first slice writes no scratch. Closure happens only in the final
  slice, and only from a complete listing. A slice that throws is retried from the same offset, so a retry repeats the
  same postings. A run that is never finished stays `running` until the hourly reaper marks it partial. A reaped run counts as a failed run for its board
  (`failure_count` grows, `next_due_at` backs off; a dead board keeps its dead interval), but only when it is the
  board's latest run.
- **Per-host politeness**: `packages/collect/src/policy.ts` sets a concurrency and a start gap per platform
  (the exact values live there). For example, public JSON boards (Greenhouse, Lever, Ashby, SmartRecruiters,
  Recruitee, Teamtailor) use 4 in flight per host and no gap, while Workday, Oracle Cloud and most tenant
  platforms use 2 in flight and a 250 ms gap. The gap is enforced across invocations by a `HostGate` Durable Object
  per host (SQLite storage, one number: the next free time). Every gated request waits for a slot first; retries
  do not. Sweep lanes add measured floors/ceilings: Workday's defaults (concurrency 8, perHost 2, gap 250 ms,
  lane-wide 8 requests/s) must not be raised — a 6×16 Workday run drew a Cloudflare challenge from `wd3`.
- **Failure kinds**: a 404 on a board's first request is `not_found` and counts toward dead (three in a row). A redirect
  off the host allowlist is `blocked` (issue code `blocked`): a failed run that never counts toward dead, because the
  source did not answer rather than saying it is gone. Only a successful listing resets the not-found streak.
- **Observability**: when the collector runs, one JSON line per cloud invocation (`source`, `platform`, `outcome`:
  `complete`, `partial`, `not_found`, `blocked`, `continued`, `busy`, `skipped`; `listed`, `changed`, `requests`,
  `subrequests`, `wall_ms`). Status (ingest token):
  `GET /v1/admin/collect/status` shows due counts by tier and platform, runs in flight, and the last 24 hours.
- **Admin**: `POST /v1/admin/sources` (registers reviewed configs and the hot list; `tallo register`),
  `POST /v1/admin/collect` with `{sources: [...]}` (collects named boards now, even with the cron off),
  `POST /v1/admin/sources/revive` with `{sources: [...]}` (clears dead status and the 404 streak; `tallo revive`), and
  `POST /v1/admin/sources/retire` with `{sources: [...], dryRun}` (removes a reviewed retired board's rows; `tallo
  retire`). All need the ingest token.

Limits: a Worker's subrequests per invocation are 10,000 on the paid plan; the slice budget is 800 so a slice has room.
R2 and D1 calls, Durable Object calls and every outbound request count against it. A listing is not sliced. If one
listing alone reaches the hard limit, the invocation throws, the message is retried and then dead-lettered, and the run
is reaped as partial (nothing closes). Such a board is collected by the Mac runner instead.

## Ingest protocol (runner → API)

1. `POST /v1/runs` start (idempotent on `runId`; creates the running run row, busy 409, lease and reaper intact) returns
   the server's current stored validator. List with `If-None-Match` from that validator (versioned by platform +
   prepare version), then `POST /v1/runs/:id/sync` with `{finish, postings?}`. It diffs `postings` (each
   `{id, sourceHash}`; `sourceHash` = sha256(fingerprint + platform version)) and, when nothing changed (or when
   `postings` is absent: a 304 or a failed listing), also finalizes in the same request, answering
   `{changed: [], finalized}`. A changed board answers `{changed}`; the caller finishes it with `applyJobs` and
   `finalize`. A no-change board is 2 Worker requests and 10 D1 rows written including indexes (running run row 5 +
   source update 1 at start; source update 3 + run update 1 at finish); listings over 50,000 postings use
   `POST /v1/runs/:id/diff` instead of `sync`.
2. `POST /v1/runs/:id/diff` (large listings only) answers which postings are new/changed.
3. Detail + map + `prepareJob` for changed postings only (Worker CPU).
4. `POST /v1/runs/:id/jobs` in batches of ≤200 (`jobsBatchSchema` in `packages/contracts/src/ingest.ts`; the
   engine sends 100) with `uploaded: []` first. The server trusts descriptions referenced by any job row whose
   `source_hash` is non-empty (GC keeps referenced blobs and repairs missing ones) and always checks hashes queued in
   `blob_gc`; a hash with empty `source_hash` is unknown. Unreferenced hashes not uploaded are reported missing without
   an R2 HEAD. The runner uploads them and re-sends only those jobs with `uploaded: [hashes]`. The Mac runner
   gathers uploads from every board in flight into `POST /v1/blobs/jd` (`{blobs: [{hash, gz: base64}]}`, at most
   50, every hash verified before any is stored), because the zone blocks an IP past 120 requests in 10 s and the
   runner paces itself to 10 a second; a description of 2 MB or more goes alone through `PUT /v1/blobs/jd/:hash`.
   Callers that omit `uploaded` keep the older per-hash R2 HEAD check. `POST /v1/blobs/check`
   stays for other callers; the engine no longer uses it.
5. `POST /v1/runs/:id/finalize` with every listed id and completeness flags. Server applies closure.

There is no raw-pack upload endpoint: `PUT /v1/runs/:id/raw` was removed (#373), and an old client that sends one
gets 404 and ends partial (nothing closes). The unused `runs.raw_key`/`raw_uploaded` columns and `runs_pack_idx`
were dropped in migration 0030 (#386).

The `diff-or-finish` (diff, then finalize when nothing changed) and `finalize` endpoints remain for old clients.
`sync` keeps the same closure rules, idempotence on `runId` (a replay finds the finished run and returns its result),
`progressed`/`continueWindow` scheduling and `applied`/`progressed` result fields; a 304 board and an unchanged listing
both cost the start call plus one sync call. Deploy the API before the runner and AWS Lambdas: new clients need
`/v1/runs/:id/sync` (an old API returns 404), while old clients keep using the older endpoints against the new API.

Runs are recorded (`runs` table: runner id, collector version, counts, issues) so it is always clear
what ran where and when. Failures finalize the run as `partial`; nothing is inferred from them.

## Lifecycle

- Seen in a complete listing: `absent_runs = 0`, reopened if closed.
- Missing from a complete, non-empty (or authoritatively empty) listing: `absent_runs += 1`; at 2, `closed_at` is set.
- `updated_at` moves only when the row's duplicate group can change: it is inserted, its `dedupe_key` changes, it closes or
  it reopens. Other edits (location, pay, a first absence) leave it alone, so the hourly regroup window stays small.
- Closed jobs are purged (rows and orphaned description blobs) 30 days later by the Worker's hourly cron.
- A source that has not listed for 7 days is flagged stale (`freshness` in `queries.ts`); after 14 days
  (`STALE_HIDE_DAYS`, `packages/contracts/src/ingest.ts`) search and job reads hide its postings
  (`visibleJobs` / `sourceListed`).
- No per-job `last_seen` writes: presence is derived from set difference per complete run.

## Data model (D1, `packages/db/src/schema.ts`)

Catalog writes live in `packages/db/src/ingest/` (`runs.ts`, `diff.ts`, `apply.ts`, `finish.ts`, `retire.ts`, `prune.ts`,
with shared internals in `internal.ts`) and `dedupe.ts`.

- `sources`: configured boards + last run status, consecutive 404 count and `active`/`dead` status.
- `runs`: bounded operational history.
- `jobs`: hot narrow row: identity (`source_id`, `posting_id`), display facts as the source stated them (location
  text, city/region/country code when the source gives them, work mode, department, employment type, dates), `jd_hash`,
  `source_hash`, `facts` JSON (all locations, pay components in their own interval, experience, extras), lifecycle
  fields, `dedupe_key`/`dup_of`. There are no derived columns: no pay or experience columns, no US/tech flags, no hidden flag.
- `jobs_fts`: FTS5 over title, company, location (external-content, trigger-maintained). No descriptions.

Location display text is bounded to 500 characters; city/region values over 120 characters stay NULL
in indexed columns. Full location values remain in `facts.locations` and the source description. This keeps
malformed source place fields from rejecting otherwise valid job batches.

Quantities keep source semantics: "3+ years" is `{min: 3, kind: required}`, never a range or midpoint. Pay
components keep currency, the interval the source states (never annualized), component type and region. Unknown stays
NULL. Nothing is parsed from text: no heuristics in the database (see `decisions.md` D6). The one derived string is the
result's `pay` line: the first base pay the source stated with a rate interval, e.g. "USD 90000-95000 per hour".

## API layout

`apps/api/src/app.ts` only mounts: `public.ts` (the public reads: `GET /v1/search`, `GET /v1/jobs/:id`,
`GET /v1/jobs/:id/description`, `GET /v1/companies`, `GET /v1/titles`, `GET /v1/openapi.json`, no auth), `ingest.ts`
(runner protocol, sources and runs, all INGEST_TOKEN) and `admin.ts` (board registration, staged collection).
`search.ts` holds the ranked search that `GET /v1/search` answers.

The public surface is GET-only and served through the web Worker, which keeps an allowlist, a per-address limit and an
edge cache in front of it (see `docs/runbook.md`, "Public API"). The response shapes, limits and cursor rules are defined
once in `packages/contracts/src/public-api.ts`; `/llms.txt` and `/v1/openapi.json` are generated from the same schemas.
Public answers are CORS-open (`*`) and answer `OPTIONS`: the reads are credential-free and GET-only. Discovery endpoints
read the small `companies` and `title_tokens` tables that `packages/db/src/ingest/apply.ts` maintains, never a scan of `jobs`.

## Search

The free-text feed (`GET /v1/jobs`) is retired: it was newest-first keyset paging over an FTS match, and nothing public needs
it. `GET /v1/search` is the public search. The results list is a ranked search (`rankedJobs`): title phrases ORed in one FTS MATCH, places and companies
ANDed, the best 10,000 index entries by bm25 (`FTS_WINDOW`) joined to rows, filtered and cut to the best 2,000
visible candidates (`RANK_CANDIDATES`), collapsed to one row per company and title, paged by offset up to 300.
A hit's `locations` is the count of open `dup_of` siblings of that canonical row, this one
included, exactly the group `/v1/jobs/:id` lists as `variants`. Visibility is one predicate (`visibleJobs`): open,
canonical (`dup_of IS NULL`), from a source that listed within 14 days (`STALE_HIDE_DAYS`). The query narrows by
title phrases, companies and places, plus the structured `country` and `postedWithin` filters below.
The same search also takes `sort`: `recent` and `posted` order every open location by `sort_at, id` (the stated posted
date, else first seen), `posted` adds `posted_at IS NOT NULL`, and `added` orders by `id`; all three skip the bm25
candidate cut and the duplicate collapse. Two structured filters, `country` and `postedWithin`, apply to every sort and
are bound into the cursor checksum: `country` keeps rows whose source stated one of the codes (null never matches; no
inference from text), and `postedWithin` bounds `sort_at`, the same value `recent` orders by. Neither adds an index;
date sorts sort the bounded FTS candidate window (D23 dropped the unused `jobs_sort_at_idx`). `added` uses the primary key. `relevance` remains the default. Search sits behind these query functions;
vector/context search would be another implementation of the same query surface.

## Cost (v1: ~11.5k boards collected daily, ~635k open jobs)

Workers Paid $5 + domain; D1 and R2 stay inside included allowances. No AI runs in the product (D15).

Every active board is due daily (D24): about 11.5k board-runs/day (345k/month), each a start call plus one sync
call for an unchanged or 304 board. A no-change board costs 2 Worker requests and 10 D1 rows written including
indexes (9 D1 statements for a full unchanged listing, 7 for a 304); changed runs add about 7 rows per changed
posting and 9 per new posting. At paid overage rates (D24), modelled daily-schedule collection is about
**$14.9/month before and $14.7/month after the D24 cuts** (11.5k boards/day, ~3 changed/new postings per board/day,
2.7 GB D1): D1 writes $11.11/month, D1 reads ~$0.45 -> ~$0.21, D1 storage $2.02, Workers requests $0.26, R2 Class A
~$0.93, Class B ~$0.08 — far inside included allowances in practice.

D1 writes are the scarcer allowance. A sustained day above ~1.6M rows written (50M/month included) means a bulk
re-map (a platform `version` bump), a purge/GC catch-up, or a stuck retry loop; check `wrangler d1 info` and
`tallo maintenance status` (runbook). New job rows write ~4 real index entries (D23 dropped unused
`jobs_sort_at_idx`); unchanged postings are not rewritten. Raw packs are not written. Descriptions are gzip in R2
(`jd/<sha256>`); the status snapshot refreshes every 4 hours and the catalog recount weekly. Public search and
collection bounds are above and in `packages/contracts` (`SEARCH_RESULT_CAP`, `FTS_WINDOW`, `DATE_SORT_WINDOW`).
The AWS daily canary stays within the AWS free tier (measured 2026-12-24 via the Free Tier API, expected $0/month;
check `aws freetier get-free-tier-usage`, not Cost Explorer, which charges per call).
