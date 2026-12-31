# Decisions

Short ADR-style log. Newest first. Add an entry when a choice would otherwise be re-litigated.

**D30. Versions travel apart from the change hash (2026-12-31).** The listing hash included the platform `version`
and `PREPARE_VERSION`, so a bump made every stored row look changed, and apply rewrote each one for its new hash even
when its content came out identical: a `PREPARE_VERSION` bump cost about 3M row writes, near two days of the included
allowance, and three such waves ran in a week. The hash is now the fingerprint alone (the same value keys the detail
cache), and each board records the versions its last listing run mapped with (`sources.map_version`). A run whose
versions differ from the board's (or a board with none) gets every listed posting back as changed; the runner re-maps
them from its cache, and apply writes only the rows whose content changed. Rows that re-map did not reach keep a
matching hash over old content, so it clears their hash: postings the run could not apply (`unappliedIds`) and open
rows it did not list (an incomplete listing). A closed posting listed again is always re-mapped, since it may have
missed a bump; clearing closed rows instead would write about 2M rows per bump. Collectors that send no versions are
diffed by hash alone. Switching costs one rewrite of every open row (every stored hash changes), and an old collector
running after a new one flips a board's hashes back, so the API, the sweep and the canary switch together. Supersedes
the version part of D10.

**D29. Posting details are cached on the Mac, not in Cloudflare (2026-12-29).** A version bump marked every posting of
a platform changed, and with no raw payload kept, the runner re-fetched every detail: Workday and Eightfold took days at
the rates their hosts allow. The runner now keeps each posting's detail in one local SQLite file
(`~/Library/Caches/tallo/details.sqlite`; `node:sqlite` and `node:zlib`, no dependency), keyed by the listing
fingerprint without the versions, and a changed posting with an unchanged fingerprint is re-mapped from it with no
request. Local, not R2: only the Mac collects detail platforms, R2 would bill one write per changed posting, and raw
details can name recruiters, which should not sit in Cloudflare. An entry is served for 30 days only: some listings
(FedEx, Walmart, Radancy, SuccessFactors) are bare ids, so before the cache a bump was their only refresh, and it
still is for details older than that. A complete, proven listing drops the board's closed postings,
so the file holds about the open postings of detail platforms. Losing it costs one re-fetch, nothing else.

**D28. One collector, one engine path, one call per unchanged board (2026-12-24).** The Mac menu-bar sweep collects
every board; nothing else is kept on standby. **Removed:** the Cloudflare cloud collector (queue, dead-letter queue,
`HostGate` Durable Object, five-minute cron, `/v1/admin/collect`), the GitHub Actions sweeps and `tallo sync`'s
shard/egress flags, the parity script, the sliced engine path and its `work/` scratch GC, and the AWS
DynamoDB/SQS/compactor/Parquet lake with its dbt project. Each was idle cost or a second way to do one job. **AWS** is
one Lambda a day that claims at most 20 single-request boards (`POST /v1/sources/claim`) and alarms on any failure:
a canary from a second network, inside the free tier. **Leases:** a run row lives from the moment it has work, and
the collector renews all its runs in one `POST /v1/runs/heartbeat` every 5 minutes. A run is live while heard from
within 30 minutes and started within 8 hours, so a killed collector frees its boards in half an hour instead of 2 hours,
and a run may last up to 6 hours (`MAX_RUN_MS`) without a per-board budget. **One-call start:** the collector lists
first (with the validator it already has from `GET /v1/sources` or the claim), then `POST /v1/runs` carries the run,
its finish and the listing. An unchanged board, a 304 or a failed listing is recorded finished in that call: 1 Worker
request and 7 rows written instead of 2 and 10. The record is an `INSERT … SELECT` guarded by the run id and by no
live running run, so concurrent starts stay safe; only a changed board opens a running run. Accepted cost: a 409 for a
board another collector holds arrives after listing, not before (rare with one collector). **Pacing** is the only limit
on collection: the details phase stops only at 10 requests per changed posting (a loop guard), a 429 with a
`Retry-After` over 2 minutes trips the host's breaker instead of waiting inline, and a sweep board past 20 minutes
frees its lane slot. **No compatibility paths:** `applyJobs` requires `uploaded`, finalize always answers `applied`,
and the stored `rare` tier became `normal` (migrations 0032, 0033). Supersedes D3, D20 and the second-call sync in D24.

**D27. Accepted collection limits: Qualcomm throttling and the iCIMS outage (2026-12-24).** (The Qualcomm part is
superseded: Eightfold boards now list from the sitemap plus one search page, see `architecture.md`.) **Qualcomm (#366,
closed as accepted):** its Eightfold PCSX search host never completes a full ~2,234-posting listing. Probed
2026-12-24: 429 on page 1 at 5 s spacing, and after a 60 s pause 8 pages (80 rows) then 429 at `start=80` at 10 s
spacing, with no `Retry-After` or rate-limit headers (body `Please try again later`). Fixed floor stays 2.5 s;
listings stay `complete: false` and never close postings; postings hide after 14 days without a complete listing.
**iCIMS (#365):** iCIMS took its products offline on 2026-12-17 (security incident; DNS wildcard withdrawn), so all
36 iCIMS boards fail. Keep the boards, do not retire them; restoration is expected no earlier than 2026-12-29.
Re-probe after that date and retire or move any board that does not return.

**D26. Typed-field promotion is deferred until after v1 (#378).** With every useful source field now recorded
(#354, #357), recurring structured facts without a typed contract field stay verbatim in `extras`: postalCode,
streetAddress, regionCode, latitude/longitude, employmentTypeCode, createdAt, shift, educationLevel, language,
skills, organization/costCenter, applicantLocationRegions and directApply. Promoting them to typed fields needs
version bumps on about 15 platforms and a full re-map (~10M D1 row writes), so do it once for all platforms after
v1; facts are already stored without loss in `extras`.

**D25. Raw source packs removed (#373).** Collection maps in memory and no longer writes raw source packs: the API
dropped `PUT /v1/runs/:id/raw` (old clients get 404 and finish partial, never closing jobs) and contracts/runner/AWS
no longer carry raw keys. The unused `runs.raw_key`/`runs.raw_uploaded` columns and `runs_pack_idx` were dropped in
migration 0030 (#386), and the one-off `raw-packs` cleanup tool/route was removed after deleting the legacy `raw/`
objects. Descriptions remain content-addressed gzip in R2 (`jd/<sha256>`); D1 keeps only facts, an excerpt and
hashes.

**D24. Every board is collected daily; ingest does less D1 work per board (2026-12-24).** Two bottlenecks kept the
catalog behind the boards' rate limits. **Schedule:** `normal` was a 7-day interval, so with closure requiring 2 complete
absences a closed posting took ~14 days to close and a new posting could wait a week. Every tier now has the one-day
interval (`SCHEDULE.interval` in `packages/contracts/src/schedule.ts`); `hot` remains the label from `sources/hot.json`
(status grouping; a newly hot board is made due now on registration), and the legacy stored `rare` value stays in the
schema (avoiding a table-rebuild migration) but is also daily. **D1 pressure:** `wrangler d1 insights tallo` for the
menu-bar sweep day showed the top app queries by total time were the finalize/sync duplicate regroup (12,488 runs, 51.8s,
6.8M rows read; 545 rows/call from a per-row `sources` join and an `ORDER BY jobs.id` temp sort), per-posting job upserts
(204,134 runs, 48.1s, 1.63M rows written — mostly the #354 mapper version re-map), `diff` scanning every source row
including closed rows (9,543 runs, 42.1s, 1.42M rows read), and finalize's whole-source open scan (10,973 runs, 9.5s,
2.0M rows read). At 80 boards in flight those bursts tripped D1's 10-second resource guard, which the API maps to 503
`Database busy` with `Retry-After: 10`; the runner's ky retry already waits that header exactly, and the sweep guard
pauses starts. **Second-call sync** (superseded by D28's one-call start): `startRun` still creates the running run row before listing (busy 409, lease and
reaper intact) and returns the server's current `listing_validator`, used for the conditional listing request; it also
records `last_run_at` at start and only updates that column when the source config is unchanged. The new
`POST /v1/runs/:id/sync` (`{finish, postings?}`) takes the already-started run, diffs the listing and, when nothing
changed (or with no postings: a 304 or a failed listing), finalizes in the same second call. A changed board answers
its changed ids for `applyJobs` and a later `finalize`. A no-change board is therefore 2 Worker requests, 9 D1
statements for a full unchanged listing (7 for a 304) and 10 D1 rows written including index entries (start: source
update 1 + running run insert 5; finish: source update 3 + run update 1), the same 10 rows and 2 requests as
`origin/main` today but 13→9 (full) and 10→7 (304) statements; a 100-posting new board's first apply pass drops from 5
to 2 statements; a board with 5 changed postings drops from 29 to 23 statements. **Less D1 work per query:** `startRun`
answers replay/retiring/busy in one probe; `applyJobs` joins the run+source read, checks `blob_gc` and live references
in one union statement, delays the stored-row read until a description is ready and skips the no-op source update;
`diff` and `sync` look up only the listed posting ids through the unique index in one batched statement (closed rows
are no longer read); `finalize` reads the run and source together and derives the regroup keys from its own open scan
on complete listings; `regroup` drops the per-row `sources` join and `ORDER BY` in favour of one freshness lookup per
distinct source (599 → 402 rows read for 100 keys on local D1); title tokens insert in one `json_each` statement.
Closure transitions are guarded by the row state they read (`absent_runs`, `closed_at`) and the run's `stillRunning`
guard, so concurrent complete runs cannot count one absence twice (the partial-run invariant intact). `finishCore` carries the same
`applied` and `progressed`/`continueWindow` semantics as the old finalize: the running row exists from start, so
`min(runs.startedAt)` anchors first-run progressing partials naturally, and a reaped run still returns `applied: false`
to the engine's `lapsedOutcome`. **Cost at paid overage rates** (verified in Cloudflare docs: D1 rows read
$0.001/M, rows written $1/M, storage $0.75/GB-mo; Workers requests $0.30/M, CPU $0.02/M ms; R2 Class A $4.50/M, Class B
$0.36/M), modelling 11.5k boards/day (345k board-runs/month), 3 changed/new postings per board/day (80% changed at 7
rows, 20% new at 9 rows) and 207k new descriptions/month: D1 rows written 11.11M → 11.11M ($11.11; fixed run overhead
3.45M unchanged, plus the skipped no-op source updates in multi-batch applies); D1 rows read ~450M → ~210M ($0.45 →
$0.21); Workers requests 866k unchanged ($0.26); Workers CPU at 5 ms/request unchanged ($0.09); R2 Class A ~$0.93
(unchanged); R2 Class B ~$0.08 (unchanged); D1 storage 2.697 GB measured in production = $2.02 (unchanged). Nominal
steady-state collection total ≈ $14.9 → $14.7/month at overage rates, ~$0.2/month less, and well inside the included
allowances in practice; the main gain is lower D1 burst time (503 headroom). Production `wrangler d1 info` showed
3.66M rows written in the observed day ($110/month if sustained): that day included the #354 version re-map and
purge/GC catch-up, not steady state. Supersedes the weekly part of D20.

**D23. The `jobs` table keeps only the six indexes a query actually uses (2026-12-24).** Every `jobs` insert writes
all of them and D1 bills index entries in `rows_written`, so the seven-index set was write amplification. Dropped
`jobs_sort_at_idx (sort_at, id)` via migration `0029_complete_mandroid.sql`: `EXPLAIN QUERY PLAN` showed the date sorts (`recent`, `posted`) already seek the
FTS rowids and sort the bounded `DATE_SORT_WINDOW` rows in a temp b-tree; the index was never selected. Kept:
`jobs_source_posting_idx` (unique upsert target, source-scoped reads, stale regroup), `jobs_dedupe_idx` (open rows by
group key in `regroup` and full rebuild), `jobs_dup_of_idx` (variants, ranked siblings, regroup duplicates),
`jobs_updated_idx` (hourly regroup window), `jobs_jd_hash_idx` (purge/GC/apply reference check), and
`jobs_closed_idx` (closed-job purge). A 100-new-posting local write-cost run drops from 797 to 697 index entries with rows
unchanged; the remaining indexes are each needed to avoid a `jobs` scan.

**D22. The Mac sweep is limited by the job boards, not by Tallo's own API (2026-12-24).** The zone's cost backstop
(120 requests in 10 s per IP) stalled every lane on 429s from `tallo-api`. Kept the rule; instead the runner sends a
secret `x-tallo-runner` key that a zone Skip rule exempts (runbook), batches job descriptions into
`POST /v1/blobs/jd` (50 a request, each hash verified, a 25 MB inflate budget per batch), and paces itself to 10 a
second when it has no key. Light lanes take more boards at once (concurrency overlaps API round trips; `perHost` still
caps what each board sees) and the sweep fills freed slots least-served lane first. Workday holds 3 boards: at 14 its
pods throttled the IP as a whole (225 429s in 10 minutes), and 6 still drew 67; a multi-host lane's gap stays within a
pod's 30 s cap, because a learned 2-minute gap stalled every Workday board. Rejected: writing D1 from the Mac (only the rate-limited Cloudflare REST API reaches D1
from outside, and it would be a second write path beside `ingest.ts`), and raising the rule for everyone. A sweep's
Cloudflare cost is unchanged: the same requests and rows, sooner.

**D21. The country filter reports what it hid (2026-11-28).** (The Eightfold sites do state a country: the ISO code ending
each `standardizedLocations` entry, read since 2026-12-24.) `country=US` on a board whose source states no country
(Greenhouse, Gem, Pinpoint, Jobvite, Personio, Netflix and the Eightfold sites state free-text places only; about 21%
of open postings overall) returned nothing, silently. Nothing is inferred to fix that. Instead the search answer has
`excludedNoCountry`: with a `country` filter, on the page where the list ends, the number of matching postings the
filter left out because `country_code` is null (same candidate window and counting unit as the list; one extra bounded
read, skipped while more pages follow). The note repeats it and llms.txt says to retry without `country`. Separately,
`sourceLocation` now also resolves a stated ISO alpha-3 code and a few country-name variants; no platform's `map`
changed, so no `version` was bumped and existing rows pick the values up when their postings next change.

**D20 (superseded by D28). Keep two thin collection adapters and one current contract (2026-11-22).** Cloud collection remains a first-class migration target. Mac and cloud share the engine, source policies and structured failure decisions. Current writers must supply dedupe keys and implement diff-or-finish; its large-listing diff path remains necessary. The backfill endpoint is retired after checking the live catalog has no missing keys. `apps/api/wrangler.json` is the canonical deployment/local configuration, mapped by the cf adapter. Manual Mac collection stays active; named cloud collections work with scheduled collection disabled. Normal/rare tiers remain weekly labels on persisted sources; merging them would add schema churn without simplifying the active algorithm.

**D19. Structured search filters and field availability (2026-11-23).** `GET /v1/search` takes `country` (up to 8
ISO 3166-1 alpha-2 codes, normalized to uppercase) and `postedWithin` (1 to 365 days on `sort_at`, the stated posted
date else first seen). Both apply to every sort mode and are bound into the cursor checksum, so a cursor cannot change
a filter. Country matches only rows whose source stated a code: coverage is partial (about 74% overall; some large
boards state only free text), rows with null never match, and no country, date, pay or work mode is inferred from
location or description text. `postedWithin` reads the same `sort_at` as `recent`, so a first-seen fallback counts in
the window; `posted` still lists only stated dates. No index is added: the window uses `jobs_sort_at_idx` (that
index was dropped in D23 once EXPLAIN showed the date sorts never selected it). `llms.txt`
now carries pretty-printed, schema-valid example responses (its size ceiling rose from 12 KB to 30 KB), linked
endpoints, a zero-result recovery path, the remote work-mode rule and a field-availability section; nullable response
fields carry the same caveat as their OpenAPI descriptions.

**D18. Server-side search sorting (2026-11-22).** `GET /v1/search` takes `sort`: `relevance` (default, unchanged
bm25 ranking), `recent` (`sort_at DESC, id DESC`), `posted` (the same order, but only rows with a source-stated
`posted_at`) and `added` (`id DESC`). `sort_at` is the source's posted date, else first-seen, so `recent` has a
deliberately mixed and documented meaning; `posted` never substitutes first-seen. Date modes still use the FTS MATCH
for title/company and the same visibility and place/remote filters, but skip the 2000-candidate bm25 cut. They also do
not collapse duplicate locations: each open location is its own hit, while `locations` still counts its open `dup_of`
siblings. One index, `jobs_sort_at_idx (sort_at, id)`, serves both date sorts and the `posted_at IS NOT NULL` filter;
`added` needs no index. (The index was later dropped in D23.) Cursors now bind `sort` in their checksum, so cursors minted before this change fail once with
`invalid_cursor`. Reason: a caller who wants recent postings should not have to fetch and re-sort capped relevance
pages, and no posted date is invented for a source that stated none.

**D17. Agent-facing public contract v2 (2026-11-21).** Response `apiVersion` is `"2"`. Search hits add
`compensation` (the source's stated bands verbatim), `employmentType`, `countryCode` and `sourceLastListedAt` (the
board's last complete listing, not a per-posting sighting). `locations` now means the open `dup_of` siblings of the
hit, this one included — the same group `/v1/jobs/:id` lists as `variants` — instead of a count over the candidate
set. Search answers also carry `count`, `hasMore`, `capped`, `expandedLocations`, `remote` and `asOf`; `capped` means
the 300-result cap stopped the list, never that more results exist. `title` is optional when `company` is given.
New discovery endpoints (`/v1/companies`, `/v1/titles`) read small ingest-maintained tables, never a scan of `jobs`.
`/v1/openapi.json` is generated from the same zod schemas as `/llms.txt`. Public answers send
`access-control-allow-origin: *` and answer `OPTIONS`; the contract states that titles and descriptions are untrusted
employer text. Closed postings answer 410 `closed`; absent ids 404 `unknown`; hidden sources 404 `source_hidden`.
Reason: LLM callers were inferring types from prose and could not tell freshness, closed state or why a field was a
number. No value is derived from text; the additions are source-stated facts or pure pagination/freshness metadata.

**D16. Public read API for the user's own AI (issue #75).** `GET /v1/search`, `GET /v1/jobs/:id` and
`GET /v1/jobs/:id/description` are public, GET-only and need no token; they replace the free-text `GET /v1/jobs` and
`POST /v1/jobs/search`. The web Worker forwards exactly the three paths, with a per-address limit and an edge cache, and
serves `/llms.txt` (generated from the same schemas). Reasons: the reader's own AI judges fit, so the API returns facts,
short hits and whole descriptions (read in pieces only on request), never a whole catalog; cursors are bound to their query so a page cannot be replayed
against another search; errors are written for a model to correct. `READ_TOKEN` is retired. The API's own custom domain
refuses the reads (`READS_BLOCKED_HOST`), so the web's limit and cache cannot be bypassed there (see the runbook).

**D15. Public read-only search; no personal data, no AI in the product.** Tallo serves job search to anyone: the API's
job reads (`GET /v1/jobs`, `POST /v1/jobs/search`, `GET /v1/jobs/:id`) and the web home and `/search` pages, which are
plain HTML forms. The assistant, resume builder, application tracker, saved searches, profile, status page and access-key
cookie are gone, with their tables (migration `0020_drop_personal_tables`) and their packages (`ai`, `resume`, `search-ai`).
Relevance is for the reader: each result links to the employer's application and the reader's own AI can do the judging.
Superseded: D13, D14. Their notes stay below as history.

**D14 (superseded by D15). Resumes are structured data, drawn to PDF in the browser.** A `Resume` (zod, `contracts/resume.ts`) plus a `ResumeStyle`
is the source of truth, stored as JSON in `resumes` (personal layer, keyed by user, `job_id` 0 = base, a posting id = the copy
tailored to it). The PDF is made client-side by `@react-pdf/renderer`: PDF standard fonts, real text in reading order,
and a density search (`DENSITIES`, binary search by page count) that picks the roomiest layout fitting the page limit, so
fitting is code, not a prompt. pdf.js draws the preview (the same on phones) and reads an uploaded PDF's text on the device.
Rejected: LaTeX/WASM (the reference app's route): a 324 MB TeX Live download, LaTeX errors to repair, and a long prompt to make
a model keep to one page. AI never rewrites facts: `applyTailoring` takes employers, titles, dates and schools from the
original and drops any bullet that states a number, or any skill, the resume never contained. Free-form edits are not
held to that, so the UI says so and offers undo. Nothing the model writes is stored until the person edits or saves.

**D13 (superseded by D15). The AI assistant builds the search; the database produces the list.** One streamed `ToolLoopAgent` with `search_jobs`, `read_job`
(full text, never cut) and `explain_jobs` (validated notes). The shared contract is a search spec; the results list is the database's
answer to the assistant's last `search_jobs`, so a model never writes list data and cannot hallucinate it. `packages/ai` maps a role to
any AI SDK provider; `packages/search-ai` has no database imports (`JobsPort`). Resume and edited profile are stored per user; chats are
not. See `ai-search.md`.

**D12. Libraries over hand-rolled machinery.** ky + p-queue (HTTP), html-to-text + entities, i18n-iso-countries,
safe-stable-stringify, Hono, Drizzle, commander, pino. Effect was considered for runner orchestration and skipped:
the flow is linear, so its cost (style, learning curve) outweighs the benefit. Revisit if orchestration grows.

**D11. Platform = list + detail + map + fingerprint in one folder.** Adding a platform touches one folder and one
registry line. `map` is pure code beside the collector; collectors still never touch a database.

**D10. Diff by source fingerprint, not mapped facts.** `sourceHash` = fingerprint(listing) (versions apart since
D30). Daily runs fetch details only for changed postings; bumping a platform version re-processes that platform.

**D9. No per-job `last_seen`.** Presence comes from set difference against each complete listing; this avoids
writing every row every day (~9M writes/month at 300k jobs).

**D8. Closure rule.** Complete, non-empty (or authoritatively empty) listing, absent in 2 consecutive runs. Purge 14 days after closing (30 until 2026-12-31: about 35k closures a day made 30-day retention fill the included 5 GB of D1).

**D7. Heavy data in R2, lean facts in D1.** Descriptions (gzip, content-addressed, text only) live in R2.
D1 holds facts, an excerpt and hashes. Keeps D1 small/fast and the 10GB cap irrelevant.

**D6. No heuristics in the database; the reader judges.** The database stores facts the sources stated (structured
fields, the source's own text, hashes). It derives nothing from text: no country, region or city guessed from a place,
no pay or experience parsed from a description, no work mode or US/tech flag, no `hidden` flag. Pay keeps the source's
interval. The reader (a person, or their AI) reads titles, departments, locations and descriptions, and treats unknown as unknown. Rejected:
versioned classifiers with a reclassify job (rules that drift, plus a flag column nobody could trust). The catalog
keeps no raw source payloads, only the facts the source stated; changing a platform's `map` bumps its `version` so the
next sync re-maps every posting. Details for that re-map come from the runner's local detail cache (D29), so a bump
no longer means re-fetching every posting.

**D5. Drizzle on D1 (SQLite dialect), tests on node:sqlite.** `sqlite-core` keeps the schema portable to libSQL/Turso
or a VPS. Schema source of truth is TypeScript; FTS5 is a custom migration.

**D4. Hono API, Astro web, one Worker each.** Web reaches the API through a service binding. The API uses bearer
tokens; the web pages are public (the access-key cookie was removed in D15).

**D3 (superseded by D28). Mac is the only runner in v1.** Coordination is a `runs` table, an idempotent `runId` and one running run per
source; no leases or queues until a second runner exists.

**D2. Link out, never repost.** Every job carries the employer's apply URL; full description text is stored for
search, enrichment and (later) resume tailoring.

**D1. Clean start.** New repo, no legacy code or data. Source configs were seeded from the legacy registry's slugs.

## Open / deferred

- Closed-job history: not planned. The public API redesign shipped in D17.
- Accounts and any per-person data: not planned. The product holds no personal data (CLAUDE.md, invariant 4).
- A cloud collector: not kept on standby (D28). If the Mac stops being enough, build it on the same engine and ingest
  protocol, sized to its own free tier.
