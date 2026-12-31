# Architecture

## Goals and non-goals (v1)

Public, read-only job search over ~11.5k company boards. The database stores what each board states; the reader
judges fit. The Mac menu-bar app collects every board daily; a small AWS Lambda canary collects a sample from a
second network so we know collection keeps working. The web offers search on the home page, and each result links
to the employer's application. Not planned: accounts, any per-person data, AI in the product, SEO work, vector
search, closed-job history (`decisions.md` D15).

## System

```mermaid
flowchart LR
  subgraph Boards["Company boards (ATS APIs, sitemaps, pages)"]
    ATS[(Greenhouse, Workday,<br/>Eightfold, ... 60+ platforms)]
  end

  subgraph Mac["Mac (primary collector)"]
    App["Menu-bar app<br/>(SwiftUI)"] -->|runs and watches| Sweep["tallo sweep<br/>lanes per platform group"]
  end

  subgraph AWS["AWS free tier (canary)"]
    EB["EventBridge<br/>daily 08:00 UTC"] --> Canary["Lambda tallo-canary<br/>≤20 claimed boards"]
  end

  subgraph CF["Cloudflare"]
    API["API Worker (Hono)<br/>ingest + public reads<br/>hourly housekeeping cron"]
    Web["Web Worker (Astro)<br/>search page, /status, /llms.txt<br/>public /v1/* proxy + edge cache"]
    D1[("D1<br/>sources, runs, jobs,<br/>FTS, companies")]
    R2[("R2<br/>jd/&lt;sha256&gt; gzip<br/>descriptions")]
  end

  Sweep -->|"GET listings/details<br/>(per-host limits)"| ATS
  Canary -->|GET| ATS
  Sweep -->|"ingest protocol<br/>(INGEST_TOKEN)"| API
  Canary -->|"claim + ingest protocol"| API
  API --> D1
  API --> R2
  Web -->|service binding| API
  People(("People and<br/>their own AI")) -->|"search, /v1/* (GET)"| Web
```

One collection engine (`packages/collect`, `collectSource`) runs on both collectors, and both speak one HTTP ingest
protocol (`packages/collect/src/ingest-http.ts`) to the API Worker. Every catalog write is a `packages/db` function
behind an ingest route.

## Boundaries

1. **Source evidence**: what a source returned. Not in the catalog; the Mac runner keeps posting details in a local
   cache so a map change re-maps them without asking the source again.
2. **Catalog**: normalized jobs with what each source stated. Lean rows in D1; descriptions gzip in R2.
3. **Read surface**: the API's job reads and the web search pages, both over the catalog only.

Package boundaries are not deployment boundaries: one Worker serves the API, one serves the web UI. The web Worker
runs at the edge next to the reader and holds the edge cache; the API Worker uses Smart Placement, so its several D1
round trips a request run near the database instead of crossing an ocean each.

## Collection

A _source_ is one configured board (`platform:key`, reviewed configs in `sources/*.json`). A _platform_ module
(`packages/platforms/src/<id>/`) implements:
- `list(source, ctx)`: stream listing rows, returns `{complete, emptyIsAuthoritative}`.
- `detail?(source, posting, ctx)`: extra per-posting payload (e.g. SmartRecruiters job ad sections, Workday
  description). Only called for postings whose fingerprint changed, so daily runs stay cheap.
- `fingerprint?(listing)`: the part of a listing that signals a real change (Workday drops "Posted 3 days ago").
- `map(raw, source)`: pure conversion to `MappedJob`.

The collector holds what a source returns in `RawPosting {id, listing, detail}` while mapping it. The catalog keeps
only facts and descriptions (gzip in R2, `jd/<sha256>`). The Mac runner also keeps each posting's detail in a local
SQLite cache (`~/Library/Caches/tallo/details.sqlite`, `node:sqlite`, gzip), keyed by the listing hash (the
fingerprint alone): when a version bump re-maps a board, every posting whose listing is the same takes its detail from
the cache and the source sees no request. A complete listing drops the board's closed postings from it. Clearing the
cache only costs one re-fetch. `tallo verify <source>` dry-runs a source and lists
fields `map` never reads; every platform lists its ignored fields in `IGNORED_FIELDS` with a reason.

`packages/http` is the only network code: https only, a host allowlist per platform, a private-address block,
redirect re-checks, response size caps, retries with `Retry-After`, and per-host concurrency and start gaps. A host
that keeps refusing (3 rate refusals or 8 plain 403s in a row) is held in a breaker for 5 minutes, doubling to an
hour; a 429 whose `Retry-After` is longer than two minutes trips it at once for that long, so no request waits it
out inline.

### Platform notes

- **Greenhouse**: one list call (`?content=true&pay_transparency=true`) returns every job with content and pay
  ranges; application questions and compliance are not kept, so there is no detail call.
- **Lever / Ashby**: the list call is complete (descriptions, pay when published). Ashby unlisted rows are dropped.
- **SmartRecruiters**: paged list (100) plus per-posting detail for the job ad sections.
- **Workday**: every query is capped at 2,000 results. The collector splits capped slices by facet (state, job
  family, ...) recursively and dedupes by `externalPath`. A slice that cannot be split reports `complete: false`,
  which blocks closure.
- **Eightfold** (Microsoft, Starbucks, Qualcomm, Morgan Stanley, Ericsson): the search API's quota cannot page a
  board to its end in a run, so the listing is the tenant's sitemap (every open posting and its `lastmod`) plus the
  newest search page (the reported count and postings too new for the sitemap): two requests a board. Complete only
  when the distinct ids equal the count exactly and the page shares a posting with the sitemap (proof the sitemap
  lags by less than a page). `lastmod` is the fingerprint.
- **Accepted limits (D27)**: iCIMS boards fail while its provider outage lasts (#365). Incomplete listings never
  close postings.

## Where collection runs

- **Mac (primary)**: the menu-bar app (`apps/mac`) runs `tallo sweep`, which collects every board, one lane per
  platform group, each with adaptive per-host limits that back off on 429s and refusals and pace at 80% of the
  measured rate. Workday's defaults (concurrency 8, perHost 2, 250 ms gap, 8 requests/s per lane) must not be
  raised (a 6×16 run drew a Cloudflare challenge from `wd3`). `tallo sync` collects named or due boards by hand.
  The sweep pauses on sleep, offline and heat. Details and control commands: `runbook.md`.
- **AWS canary**: one Lambda, `tallo-canary` (`apps/aws/src/canary.ts`), invoked daily at 08:00 UTC by
  EventBridge Scheduler. It claims up to 20 due Ashby, Greenhouse and Lever boards (`POST /v1/sources/claim`;
  single-request listings) and collects them with four in parallel. A board another run holds (409) counts as
  busy, not failed. The invocation throws when any board failed, which fires the one CloudWatch alarm (SNS email).
  It stays inside the AWS free tier; `schedules_enabled` switches it off (`infra/aws/README.md`).
- **Schedule (D1)**: `sources.next_due_at` (epoch seconds) and `sources.tier` (`hot`, `normal`). Every active
  board is due daily; `hot` (`sources/hot.json`) is a label, and a board that becomes hot is due now. A seen-dead
  board waits 30 days. A failed or partial run backs off 1h, 3h, 6h, then 24h per further failure in a row
  (`failure_count`; a complete run resets it). A board that never listed anything waits 30 days after ten failures,
  and stays active. The policy is one pure function (`packages/contracts/src/schedule.ts`).
- **Run limits**: a run yields after 6 hours (`MAX_RUN_MS`; the canary passes what its Lambda has left). A run
  that applied postings after a complete listing finalizes `progressed` and the next run continues at once,
  within 7 days of the last complete run (`SCHEDULE.continueWindow`). The details phase may make 10 requests per
  changed posting (`DETAIL_REQUESTS_PER_POSTING`) before it stops as a `budget` issue: only a loop or a changed
  source reaches it. In the sweep, a board running past 20 minutes (`LONG_BOARD_MS`) stops holding a lane slot,
  so one long board cannot starve its lane.
- **Leases**: a changed board's run is `running` while its details are fetched. The collector renews the leases of
  every run it holds in one request every 5 minutes (`POST /v1/runs/heartbeat`). A run is live while it was heard
  from within 30 minutes (`SCHEDULE.leaseSeconds`) and started less than 8 hours ago (`runMaxSeconds`); the hourly
  cron marks any other running run partial (a failed run for its board).
- **Failure kinds**: a 404 on a board's first request is `not_found` and counts toward dead (three in a row). A
  redirect off the host allowlist is `blocked`: a failed run that never counts toward dead, because the source did
  not answer. Only a successful listing resets the not-found streak.
- **Admin** (ingest token): `POST /v1/admin/sources` (register reviewed configs and the hot list; `tallo register`),
  `/v1/admin/sources/revive` (`tallo revive`), `/v1/admin/sources/retire` (`tallo retire`, paged, dry-run first),
  `/v1/admin/runs/abandon` (release a board's stuck run), `/v1/admin/dedupe` (regroup now) and the maintenance
  routes behind `tallo maintenance`.

## Ingest protocol (collector → API)

```mermaid
sequenceDiagram
  autonumber
  participant C as Collector (Mac sweep or canary)
  participant B as Board
  participant A as API Worker
  participant D as D1 / R2
  Note over C: validator from GET /v1/sources (Mac)<br/>or the claim (canary)
  C->>B: list (If-None-Match: stored validator)
  B-->>C: postings, or 304
  C->>A: POST /v1/runs {run, finish, postings: [{id, hash}]}
  A->>D: probe + diff listed ids against stored hashes
  alt nothing changed, a 304, or a failed listing
    A->>D: one batch: closures, board health, schedule, finished run row
    A-->>C: {changed: [], finalized}
  else postings changed
    A->>D: open a running run (the board's lock)
    A-->>C: {changed: [ids]}
    loop every 5 min while details run
      C->>A: POST /v1/runs/heartbeat {runIds} (all held runs)
    end
    C->>B: detail for each changed posting
    C->>A: POST /v1/runs/:id/jobs {jobs, uploaded: []}
    A-->>C: {applied, missingBlobs}
    C->>A: POST /v1/blobs/jd (missing descriptions, ≤50 a batch)
    C->>A: POST /v1/runs/:id/jobs {missing jobs, uploaded: [hashes]}
    C->>A: POST /v1/runs/:id/finalize {seenIds, completeness}
    A->>D: closures, board health, schedule, regroup
  end
```

1. **Start** (`POST /v1/runs`, `syncRunSchema`): sent once the board is listed, with the run, its finish
   (completeness, requests, issues, validator, `mapVersion`) and the listing as `{id, hash}` (`hash` = sha256 of the
   fingerprint alone). The server diffs the listed ids against stored hashes, or answers every listed id when the
   board's recorded `map_version` differs (a version bump re-maps the board once; apply writes only rows whose content
   changed). An unchanged board, a valid 304 or
   a failed listing is recorded finished in that one call (`{changed: [], finalized}`). A changed board opens a
   running run and answers `{changed}`. Idempotent on `runId`: a replay answers what the first call did. 409 while
   another live run holds the board or the board is retiring.
2. **Details**: fetch, map and `prepareJob` the changed postings only.
3. **Jobs** (`POST /v1/runs/:id/jobs`, batches of 100): applied with `uploaded: []` first. The server answers the
   descriptions it does not hold (`missingBlobs`) without an R2 HEAD; the collector uploads those
   (`POST /v1/blobs/jd`, at most 50 a request, every hash verified before any is stored; 2 MB or more goes alone
   through `PUT /v1/blobs/jd/:hash`) and re-sends only those jobs with `uploaded: [hashes]`. The Mac batches uploads
   from every board in flight, because the zone blocks an address past 120 requests in 10 s.
4. **Finalize** (`POST /v1/runs/:id/finalize`): every listed id and the completeness flags. The server applies
   closure (only a complete listing with every detail attempted closes anything).

Runs are recorded (`runs`: runner id, collector version, counts, issues), so it is always clear what ran where and
when. Failures finalize the run `partial`; nothing is inferred from them.

## Lifecycle

- Seen in a complete listing: `absent_runs = 0`, reopened if closed.
- Missing from a complete, non-empty (or authoritatively empty) listing: `absent_runs += 1`; at 2, `closed_at` is set.
- `updated_at` moves only when the row's duplicate group can change: it is inserted, its `dedupe_key` changes, it
  closes or it reopens. Finalize regroups the keys its run changed; the hourly cron's incremental pass is the safety
  net (and regroups boards that crossed the 14-day hide threshold).
- Closed jobs are purged (rows and orphaned description blobs) 14 days later by the hourly cron (`CLOSED_RETENTION_DAYS`).
- A source that has not listed for 7 days is flagged stale (`freshness` in `queries.ts`); after 14 days
  (`STALE_HIDE_DAYS`) search and job reads hide its postings (`visibleJobs`).
- No per-job `last_seen` writes: presence is derived from set difference per complete run.

## Data model (D1, `packages/db/src/schema.ts`)

Catalog writes live in `packages/db/src/ingest/` (`start.ts`, `apply.ts`, `finish.ts`, `runs.ts`, `retire.ts`,
`prune.ts`, shared rules in `internal.ts`) and `dedupe.ts`.

- `sources`: configured boards, schedule (`next_due_at`, `tier`), health (status, failure streaks), last listing
  validator.
- `runs`: bounded operational history (pruned after 30 days), with `heartbeat_at` for the lease.
- `jobs`: hot narrow row: identity (`source_id`, `posting_id`), display facts as the source stated them (location
  text, city/region/country code when given, work mode, department, employment type, dates), `jd_hash`,
  `source_hash`, `facts` JSON (all locations, pay components in their own interval, experience, extras), lifecycle
  fields, `dedupe_key`/`dup_of`. No derived columns: no pay or experience columns, no US/tech flags.
- `jobs_fts`: FTS5 over title, company, location (external-content, trigger-maintained). No descriptions.
- `companies`, `title_tokens`: small discovery tables `apply.ts` maintains.

Location display text is bounded to 500 characters; city/region values over 120 characters stay NULL in indexed
columns (full values remain in `facts.locations`). Quantities keep source semantics: "3+ years" is
`{min: 3, kind: required}`, never a range. Pay components keep currency, the interval the source states (never
annualized), component type and region. Unknown stays NULL. Nothing is parsed from text (D6). The one derived string
is the result's `pay` line: the first base pay the source stated with a rate interval.

## API layout

`apps/api/src/app.ts` only mounts: `public.ts` (the public reads: `GET /v1/search`, `/v1/jobs/:id`,
`/v1/jobs/:id/description`, `/v1/companies`, `/v1/titles`, `/v1/site-stats`, `/v1/openapi.json`, no auth),
`ingest.ts` (the ingest protocol, sources, runs, claim; ingest token) and `admin.ts` (registration, revive, retire,
abandon, maintenance; the runner's token only). `search.ts` holds the ranked search.

The public surface is GET-only and served through the web Worker, which keeps an allowlist, a per-address limit and
an edge cache in front of it (`runbook.md`, "Public API"). Response shapes, limits and cursor rules are defined once
in `packages/contracts/src/public-api.ts`; `/llms.txt` and `/v1/openapi.json` are generated from the same schemas.
Public answers are CORS-open and credential-free.

## Search

`GET /v1/search` is a ranked search (`rankedJobs`): title phrases ORed in one FTS MATCH, places and companies ANDed,
the best 10,000 index entries by bm25 (`FTS_WINDOW`) joined to rows, filtered and cut to the best 2,000 visible
candidates (`RANK_CANDIDATES`), collapsed to one row per company and title, paged by offset up to 300. A hit's
`locations` is the count of its open `dup_of` group, exactly what `/v1/jobs/:id` lists as `variants`. Visibility is
one predicate (`visibleJobs`): open, canonical, from a source that listed within 14 days. `sort` takes `recent`,
`posted` and `added` besides the default `relevance`; `country` and `postedWithin` filter every sort and are bound
into the cursor checksum. Vector or context search would be another implementation of the same query surface.

## Cost (v1: ~11.5k boards collected daily, ~635k open jobs)

Billing is treated as per request and per GB beyond the Workers Paid allowances (10M Worker requests, 25B D1 rows
read, 50M D1 rows written and 5 GB D1 storage a month; R2 10 GB free), and AWS must stay in its free tier. Nothing
may cost money while idle: no Durable Objects, queues, held connections or polling.

- **Collection**: every active board is due daily, about 345k board-runs a month. An unchanged or 304 board is one
  Worker request and 7 D1 rows written including indexes (the source update and the finished run row). A changed
  board adds the jobs, upload and finalize calls, about 7 rows per changed posting and 9 per new one. Heartbeats are
  one request per collector every 5 minutes, only while a run is open.
- **D1 reads** (measured 2026-12-24 with `wrangler d1 insights`): about 95M rows a day (~3B a month, an eighth of
  the 25B allowance), of which ingest and the hourly cron read about 35M. Ad-hoc analysis queries over `jobs` are
  the largest readers (2–16M rows each); prefer `d1 insights` (free) over scans.
- **D1 writes** are the scarcer allowance. A sustained day above ~1.6M rows written means a bulk re-map (a platform
  `version` bump or a fingerprint change), a purge or GC catch-up, or a stuck retry loop; check `wrangler d1 info`
  and `tallo maintenance status` (runbook).
- **Storage**: D1 holds no descriptions or raw payloads; closed jobs are purged after 14 days.
- **AWS**: one Lambda invocation a day, ≤20 boards, inside the free tier (check `aws freetier
  get-free-tier-usage`, not Cost Explorer, which charges per call).
