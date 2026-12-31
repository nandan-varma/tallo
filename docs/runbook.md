# Runbook

## Where things run

| Piece    | Where                                                                                     |
| -------- | ----------------------------------------------------------------------------------------- |
| Web      | Worker `tallo-web` at https://tallo.nandan.fyi (pages, public `/v1/*` proxy, `/llms.txt`) |
| API      | Worker `tallo-api` at https://tallo-api.nandan.fyi (ingest + admin; public reads refused) |
| Database | D1 `tallo` (001b036c-2e15-45c8-9284-edb9d374b849)                                         |
| Blobs    | R2 `tallo-blobs` (private): descriptions `jd/<sha256>`                                    |
| Mac      | collects every board: the menu-bar app runs `tallo sweep`; `tallo sync` by hand            |
| AWS      | daily canary Lambda, ≤20 boards (`infra/aws/README.md`); `schedules_enabled` switches it off |

Secrets: API `INGEST_TOKEN` and `AWS_INGEST_TOKEN` (the canary's; Wrangler secrets). The web has none. The runner reads `apps/runner/.env`
(`TALLO_API_URL`, `TALLO_INGEST_TOKEN`, optional `TALLO_RUNNER_KEY`). Rotate with `openssl rand -hex 32`,
`wrangler secret put`, update `.env`.

**Per-IP limit and the runner key.** The zone's rate-limit rule blocks an IP for 10 s after 120 non-asset requests in
10 s (the cost backstop). Without a key the runner paces itself to 10 requests a second to Tallo's API so it never trips
it. With `TALLO_RUNNER_KEY` it sends `x-tallo-runner: <key>`, and the zone custom rule "Tallo runner" (action Skip,
phase `http_ratelimit`, expression `http.host eq "tallo-api.nandan.fyi" and any(http.request.headers["x-tallo-runner"][*]
eq "<key>")`) exempts those requests; the sweep's D1 guard sets the pace and a 100-a-second cap stops a runaway loop.
Everyone else stays under the 120-in-10 s limit. Rotate: `openssl rand -hex 32` into `.env`, then edit the rule's
expression in Security rules (or `cf rulesets rules edit`) to the new value, in that order or the same minute. A key
the rule does not match gets the runner blocked 10 s at a time (the log shows `ingest pressure (HTTP 429)` from
`tallo-api`): fix the key or remove it from `.env`, never raise the rule.

## Release

```sh
pnpm release      # check, apply D1 migrations, deploy API, deploy web, smoke test
```

`pnpm release` stops at the first failure. Record the D1 Time Travel bookmark before each release
(`wrangler d1 time-travel info tallo --json`) so a bad deploy can be restored to it (see "Backup and restore"). The
last step, `scripts/smoke.ts`, fails when the live `/llms.txt` differs from
what this commit generates (the web Worker prerenders it, so a web deploy is what updates it), when a canary search
(`engineer`, `manager`, `analyst`, a company, a remote search, a date sort) is not a 200 in 8 seconds, or when the
API host answers public reads. A short run of 503 "Database busy" right after a deploy is retried; a lasting one fails the release.

**Release order: stop the sweep, release, then restart the collectors on the same commit.** The ingest protocol has
one version: a collector speaks only the API it was built with. Stop the menu-bar sweep (`tallo sweep stop`), run
`pnpm release` (migrations, API, web, smoke test), then restart the sweep from the released checkout and rebuild and
apply the canary (`infra/aws/README.md`) in the same window. A collector left on the other version gets 400 or 404
from the API before anything is written, so it costs a failed attempt, never a wrong closure.

Schema changes: edit `packages/db/src/schema.ts`, run `pnpm --filter @tallo/db exec drizzle-kit generate`, never edit
generated SQL (FTS is a custom migration). Migrations are forward-only and applied before the API is deployed, so write
them additive (new column or index) and make the old code tolerate them. **A release never drops a column (or index it
reads) that the currently deployed code reads; drops ship one release later.** `wrangler d1 migrations list tallo
--remote` shows unapplied migrations.

The API deploys with `cf deploy` from `apps/api/cloudflare.config.ts`. The Worker was created that way and `wrangler deploy`
refuses it ("last deployed using the declarative `exports` flow"). `apps/api/wrangler.json` is the single configuration source for local
development and `wrangler d1`; `cloudflare.config.ts` maps it into the cf deployment format. A leftover `apps/api/.cloudflare/`
makes `wrangler deploy` refuse, which is one more reason not to use it.

## Public API

`https://tallo.nandan.fyi/v1/*` is served by the web Worker, which forwards only `PUBLIC_PATHS` (`packages/contracts`) to the
API over a service binding. Everything else under `/v1` is 404 there. `tallo-api.nandan.fyi` refuses the public reads
(`READS_BLOCKED_HOST`, checked by `apps/api/test/config.test.ts`), so the proxy's rate limit and cache cannot be bypassed.
- Rate limits (`apps/web/cloudflare.config.ts`, per `cf-connecting-ip`, counters per Cloudflare location, no address is refused):
  `PUBLIC_LIMIT` 60 requests a minute for everything, and `PUBLIC_HEAVY_LIMIT` 10 a minute for _fresh wide searches_
  (4+ titles or 3+ companies, `isHeavySearch` in `packages/contracts`). A wide search already in the edge cache does not
  spend the heavy budget, so repeating a question is free; only new wide ones are limited. A caller never has to give up
  a good answer: 429 says to use fewer, more specific titles.
- Edge cache: 200 answers for the lifetimes the API sets (search 1 h, postings, descriptions and discovery 6 h;
  immutable description blobs are also cached inside the API Worker for 30 days). The cache key spells
  a question one way (lowercase words, single spaces, no repeated values, sorted), so `Manager` and `manager` share an entry; closed and hidden
  postings 60 s, unknown ids 1 h. Parameter errors are never cached.
- Logs: invocation logs are off on both Workers (`observability.logs.invocation_logs: false`); only warning/error logs are kept, and the proxy writes no per-request info line, so Workers Logs stays well under its daily cap.
- Search cost: the ranked search cuts the best 10,000 index entries by bm25 before it joins rows (`FTS_WINDOW`), then keeps
  the best 2,000 that are visible. Date sorts read the newest 50,000 matches of the query (`DATE_SORT_WINDOW`; exact below that), then page ids, then read the page. A broad word ("manager", 160k matches)
  costs about 150 ms; eight broad titles with a date sort went from 5.4 s and 2.7M rows to about 0.1 s and 0.23M. If 503s return, look at `wrangler tail tallo-api` and D1 query analytics (`rows_read`) first.
- Confirm in the dashboard that the `*.workers.dev` URL is off for `tallo-api` (it has routes, so it should be).

## Collection

Boards are listed in `sources/*.json`. `tallo register` upserts them into D1 (`sources`); removing a board from the files
does not delete its row (see "Retire a board").

**The Mac collects; nothing else does.** The menu-bar app runs the sweep; there are no launchd jobs for scraping. The
AWS canary collects at most 20 boards a day as a check, not as coverage. Every active board is due daily (D24). Postings from a board that has not listed completely for 14
days stop showing in search: keep the daily sweeps running, or a 14-day stop hides the catalog.

```sh
pnpm --filter @tallo/runner tallo register                      # after editing sources/*.json
pnpm --filter @tallo/runner tallo sync                          # every board not completed in the last 20 h
pnpm --filter @tallo/runner tallo sync -p greenhouse -n 20      # one platform, at most 20 boards
pnpm --filter @tallo/runner tallo sync --stale-hours 144        # skip boards done within 6 days (catch-up)
pnpm --filter @tallo/runner tallo verify greenhouse:stripe      # dry run: fields the mapper never reads
pnpm --filter @tallo/runner tallo abandon walmart:walmart       # release a stopped run's board now (due at once, not after the 30-min lease)
```

`tallo verify` (and `discover`) pace every host at the sweep's fixed lane/platform limits, never faster than the
host policy (1 request/s for most Eightfold hosts, 2.5 s for Qualcomm), so a dry run cannot exceed production pacing. `sync` skips boards
completed within `--stale-hours`, so a rerun is cheap and a stopped sweep resumes where it left off.
Boards tagged `"egress": "local"` (the large single-host sites: Amazon, Apple, Ericsson, FedEx, Google, Meta,
Microsoft, Morgan Stanley, Netflix, Qualcomm, Starbucks, Walmart, UPS, AT&T, and four Workday tenants) refuse or
redirect cloud addresses; the canary's claim never hands them out.

**Full sweep: `tallo sweep`.** One process, one lane per platform group (greenhouse, lever, ashby, smartrecruiters,
workday, oracle-icims, small-ats, walmart, microsoft, starbucks, apple, meta, big-sites, employer-sites), up to 80 boards in flight in total, the Mac
kept awake (`caffeinate`). A freed slot goes to the least-served lane (fewest boards running for its concurrency). For a
single-host lane, `concurrency` is not what a source sees — `perHost` is, shared by the whole lane — it is how much
ingest the lane may overlap: a changed board costs about 4 API round trips (an unchanged one, 1), so a catalog lane is limited by round trips, not by the
source (Greenhouse 24, Lever and Ashby 16, SmartRecruiters 12, small ATS 20). Eightfold boards (Microsoft, Starbucks, Qualcomm, Morgan Stanley, Ericsson) list in two requests, the sitemap and the newest search page, because the search quota (Microsoft about 3 requests in 2 minutes) cannot page a board to its end; their details run one at a time at 1 request/s (Qualcomm 2.5 s). Pacing is the only limit on a run: it yields after 6 hours (`MAX_RUN_MS`), and its details stop early only at 10 requests per changed posting (a loop guard, `DETAIL_REQUESTS_PER_POSTING`). A run that yielded after applying postings from a complete listing finalizes `progressed` and the sweep continues it at once without spending an attempt; the server accepts `progressed` within 7 days of the last complete run (`SCHEDULE.continueWindow`). A board running past 20 minutes (`LONG_BOARD_MS`) stops holding its lane's slot (beyond the lane's first long board, and never more than twice the lane's concurrency in flight), so one large first sync cannot starve the small boards. Workday runs up to 3 boards on distinct
pods, 1 request per pod at least 750 ms apart, under a lane-wide cap of 3 requests a second: Workday throttles the IP
across all its pods, and about 29,000 requests in 9 hours at 8 a second drew a "Security Check" block on every pod
(2026-12-25). Do not raise these. Oracle runs 8. Greenhouse runs at most 3 requests at a time to its one host (4 drew
a 429, 2026-12-29). A multi-host lane's gap is every pod's floor,
so it never goes above a pod's own 30 s cap. Each lane has its own queue, host limiter and settings (concurrency, ceiling, perHost, gapMs,
paused, enabled), so a rate-limited host slows only its lane. The work list is computed at start with the staleness
horizon (`--stale-hours`, default 20, and `--heavy-stale-hours` for the heavy lanes, default 48): never-synced boards
first, then the oldest completed run. While any lane has run out of work, the sweep reads the list again (one
`GET /v1/sources`, at most every 30 minutes, 5 after a failed read) and queues the boards that came due since, so a slow
lane (Workday at 3 requests a second) never holds the fast lanes to its pace. A board already queued or running is not
queued twice; one completed this sweep is parked for an hour (a read made just before it finished still lists it),
and one that failed for good, got stuck or was refused is parked for 6 hours (refused: until
its host's hold ends). The sweep ends only when every lane is idle and a read made after that found nothing; a stop
drains it as before. Rate-limit gaps also walk back down on the clock (halving after a quiet spell of 2 minutes or five
requests at the current gap, whichever is longer), so a single-board lane such as Microsoft recovers without finishing
boards. `events.jsonl` moves to `events.jsonl.1` past 5 MB. A board whose last run failed or was partial waits out the
server's back-off (`nextDueAt`: 1, 3, 6 h, then 24 h), and one that listed nothing for a week waits out the empty-board
back-off.

```sh
tallo sweep start --dry-run          # due boards per lane and the first few; collects nothing (refreshes freshness.json, boards-index.json and plan.json)
tallo sweep start [lane ...]         # needs TALLO_API_URL / TALLO_INGEST_TOKEN; Ctrl-C or SIGTERM drains, twice stops now (releases its runs)
tallo sweep status [--json]          # table + last 15 events (or status.json); safe any time
tallo sweep set ashby concurrency=2 gapMs=500     # lane: concurrency ceiling perHost gapMs paused enabled
tallo sweep set global maxInFlight=20             # global: maxInFlight paused stop
tallo sweep set budget maxRowsWritten=8000000     # budget
tallo sweep pause [lane] / resume [lane]
tallo sweep stop                     # graceful drain: no new boards, in-flight boards finish, then exit
```

**Stopping for the day.** `tallo sweep stop` (or `sweep set global stop`) drains: no new boards, in-flight boards finish,
then the process exits. That can take as long as the biggest board already running (Workday giants ran 90 minutes), so
for an immediate stop terminate the process twice: the second signal releases the boards in flight via `tallo abandon`
(10 s cap) and exits 130; a hard kill leaves each run `running` until its lease lapses (30 minutes without a heartbeat), and
without the abandon the board is held that long. Released runs go partial with `stopped`, close nothing, do not count as a failure for the board and make
it due again immediately. Either way nothing closes, and a
restart costs only the staleness: `tallo sweep start <lanes> --stale-hours 20` picks up everything not completed in the
last 20 hours. `learned.json` in the sweep dir keeps the per-pod gaps the lane ended on; a new `--dir` starts from the
configured values.

Files are in `~/Library/Logs/tallo/sweep/` (`--dir` or `TALLO_SWEEP_DIR`; `--control` for the control file alone):
`control.json` (re-read every 3 s; `set` validates and writes it, a hand edit works too, and an invalid value is ignored
with an event, never a crash), `status.json` (every 5 s: per lane state, due, done, permanent failures, stuck, deferred
with the next retry time, in-flight boards and how long each has run, requests, 429 count, concurrency and gap, boards/min,
requests/min, ETA, last 3 errors; globally in-flight, estimated D1 rows and R2 puts, budget used) and `events.jsonl`
(one decision per line, for example `ashby: 429 x3, concurrency 3 -> 1, gap 0 -> 8000 ms`, `workday: accenture deferred
6 min (409 busy)`, `budget 80% used`).

**Detail cache.** `tallo sync` and the sweep keep each posting's raw detail in
`~/Library/Caches/tallo/details.sqlite` (`TALLO_CACHE_PATH` to move it), keyed by the listing hash. After a
`version` or `PREPARE_VERSION` bump, a posting whose listing is unchanged is re-mapped from it with no request to the
source, so a bump costs one listing per board instead of one detail per posting, and D1 writes only the rows whose
content changed (D30). Entries older than 30 days are
re-fetched, so platforms whose listing never changes (FedEx, Walmart, Radancy, SuccessFactors) still pick up source edits
on a bump. A complete, proven listing drops the board's closed postings. If the file cannot be opened, the run warns and
collects without it. Deleting the file is safe while nothing runs; the next sync re-fetches what it needs. A cache error is
logged once and that posting is fetched normally.

How it steers itself. **Rate (AIMD per lane):** a 429 halves the lane's concurrency (minimum 1) and raises its gap
(doubling; with Retry-After the lane also waits it out; a 429 without Retry-After, as Microsoft answers, jumps to 8 s and
doubles from there); after 5 clean boards concurrency rises by one up to `ceiling` and the gap halves, never back into
a gap that 429ed. **Per pod, not per lane:** a 429 slows the pod that answered (its own gap, and half its board limit). Only when at least
half the busy pods complain does the lane slow too, and then it raises its own start gap rather than cutting
parallelism — two tenants out of twenty is not the lane's problem, and halving a wide lane starves the healthy pods. A
pod's board limit returns to the lane's `perHost` after a quiet spell.
**Deferral:** a board that fails with 429, 5xx, ingest 503, a network error or 409 (another run holds
it) is not retried inline: it waits with an exponential, jittered delay (about 1, 2, 4 min) while the lane works on other
boards, at most 4 attempts, then `stuck` with the reason. A 404 board, schema or validation error is `failed:permanent`
and not retried. A 409 "Run is not running" (the server reaped the run's lease) is an ordinary retry, not another run's
hold. **Sleep and pauses:** a gap of over 30 s between the sweep's 250 ms ticks means the process was frozen (Mac sleep,
including Power Nap's brief wakes, or SIGSTOP): the boards in flight then are retried without spending an attempt, new
starts wait 30 s, and API latency measured across the freeze is ignored. A retryable failure while the sweep is paused
(offline, asleep) costs no attempt either. A partial run never closes postings (the engine's rule). **Global guard:** an ingest 503 or a latency
spike halves the in-flight cap and pauses new starts briefly, then it recovers one board at a time. **Budget:** the
estimated D1 rows written (new about 20, changed 3, closed 5, plus 8 per run; first runs of a board count all as new) are
totalled; at `budget.maxRowsWritten` (default 6,000,000) every lane holds and an event asks the owner: raise the budget to
continue or `stop`. Unchanged postings are never written; the sweep adds no writes. Runs left open by a killed process are
reaped as partial by the hourly job (counted as a failed run, so the board backs off) and never close postings; to
release such a board at once, use `tallo abandon <source...>` (its runs go partial immediately with `stopped`: no
failure counted, board due again immediately; only for runs you know are dead).

**Probing the gap.** `gapMs` is where a lane starts, not a permanent cost: every 150 clean requests (and every 5 clean
boards) it halves, down to the
lane's `floorMs` (Workday and Oracle 250 ms, Walmart 200 ms, Meta 250 ms; Apple starts at 150 ms and lanes without a
floor stop at their configured gap). A gap that drew a 429 guards at 1.25x for half an hour, then that margin decays by half every 5 clean
boards, so a bad minute is not paid for all evening.

**Adaptive per-host limits.** `concurrency` stays the lane's ceiling; what a lane actually runs is `perHost` requests to
one host, one lane-wide AIMD: +1 after 150 clean requests up to the lane's `perHostCeiling`, halved on a 429 with a
hold-down, never back into a rate that drew a 429. Detail fetches to one host follow `perHost` (max 8). Workday and
Oracle are keyed per pod (tenant host), so one badly behaving pod does not slow the whole lane, and a board on a full or
held pod is not started, and a board whose pod is idle starts before one whose pod already has work, so a lane spreads
over its tenants instead of stacking boards on `wd1`. A pod's own gap is capped at 30 s (a lane's at 2 min) and walks back down on the clock as well as
on clean requests: after 2 quiet minutes it halves, so a Workday pod held at 8 s is not held there for the night. Learned values are written to `learned.json` (every minute and on exit; ignored after 7 days) so
a restart starts where the last run stopped. `tallo sweep status` shows `perHost n/ceiling` with the reason, `gap` with the floor it is probing to, per-pod rows,
and _where the time goes_ per lane: shares of source, limiter wait, cpu, ingest and retry waits, board wall p50/p90 and
requests per second per board (also in `--json`). A lane whose dominant cost stays put for five minutes says so in an
event, so a slow sweep can be read rather than guessed.

**Catalogue age files.** Besides `status.json`, a pass writes into the sweep dir: `freshness.json` (how old the boards' last complete listings are: total, oldest, median, counts per age bucket 0-1d, 1-3d, 3-7d, 7-10d, 10-14d, 14d+ and never, overall and per lane; skipped, dead and laneless boards counted apart; `dueNow`, the boards a pass started now would consider), `boards-index.json` (every configured board: lane, `lastCompletedAt`, last status, pinned, skipped, dead) and, when it ends with work done, a line in `passes.jsonl`. All come from the board states the pass already fetches (`GET /v1/sources`, one list query), written at pass start and refreshed as boards finish. `tallo sweep start --dry-run` reads the same list, collects nothing and rewrites the first two. Postings of a board that has not listed completely for 14 days are hidden, so watch the 10-14d bucket.

**Pin and skip.** `boards.json` in the sweep dir (`{"pinned": ["greenhouse:aeu"], "skipped": ["lever:x"]}`) is read at pass start and again every 3 s with the control file: a skipped board is never run (dropped from the pass if still waiting), a pinned one runs first in its lane. Pinning orders boards; it does not make a fresh board due. A wrong file is ignored with an event.

**Menu-bar app.** `apps/mac` is a macOS app that keeps the catalogue fresh without running for the sake of it: it starts a pass when a batch of boards is due (light lanes every 24 h, heavy lanes such as Workday every 48 h; `--heavy-stale-hours`), planned from the `plan.json` a `sweep start --dry-run` writes, shows how old the catalogue is, its lanes, ETA and budget, lets you pin, skip or collect a board, and holds the sweep when the Mac sleeps, goes offline or runs hot (it writes `control.json` as `tallo sweep pause` does). Unreadable or corrupt sweep files (status, settings, control, boards, plan), failed settings/control writes and launch failures raise the problem banner and log (#383); missing optional files stay normal and bad log lines are skipped and counted. It adopts a sweep that is already running. Tools that need fresh data should rely on it rather than seed by hand. See `apps/mac/README.md`.

**AWS canary.** One Lambda, invoked at 08:00 UTC, claims up to 20 due Ashby, Greenhouse and Lever boards and
collects them with the Mac's engine and ingest client (`packages/collect`). Any failed board fails the invocation,
which emails through the `tallo-canary-errors` alarm: read the Lambda's log in CloudWatch (3-day retention), then
the board's runs (the query under "A board keeps failing"). `schedules_enabled = false` switches it off. It stays inside the AWS free tier; check
with `aws freetier get-free-tier-usage`, not Cost Explorer (which charges per call).

**Change a mapper.** Bump that platform's `version`; the next sync of each board re-maps its postings and writes only the rows that changed. Group bumps into one release
when you can: each still re-maps every board of the platform once.
Map snapshots fail `pnpm check` when a map output changes without a version bump, and `field-coverage.test.ts` fails
when a fixture field is neither mapped nor named in `IGNORED_FIELDS`.

### Dead boards

Three first-request 404s in a row mark a board dead (checked every 30 days; a complete listing revives it).
`tallo sources --dead` lists them. Boards confirmed gone are removed from `sources/*.json`.

### Hosts that refuse us

After 3 rate refusals (429 or a Cloudflare challenge) or 8 plain 403s in a row with no success between (per host, or
per pod for Workday and Oracle Cloud),
the HTTP layer stops asking that host for 5 minutes and fails its requests at once (`blocked`, with the wait in
`retryAfterMs`). Then one probe decides: a normal answer closes the breaker, another refusal reopens it for twice as
long, up to an hour. A single 429 whose `Retry-After` is over 2 minutes opens the breaker for that wait at once
(capped at an hour), so no board sleeps it out inline. A blocked run is partial and closes nothing. This exists because an edge firewall (Starbucks'
CloudFront) keeps counting the requests made while it blocks an IP, so retrying through a block extends it. Long
runs log a `progress` line every 30 seconds (`done`, `total`, `perMinute`), so a stalled board is visible.

### Retire a board

Delete it from `sources/*.json`, then `tallo retire <platform:key>` (it removes the catalog rows and queues orphan
descriptions to blob GC; run history is kept until the 30-day prune). It refuses a board that is still configured. Sources over the 5,000-job/run cap retire in pages: `tallo retire`
loops `{done:false, remaining}` calls of ≤1,000 jobs; while pages remain the source has status `retiring` (not
claimed/collected, not revived/finalized, skipped by `register`, hidden from search and stats). The final page removes
the source row and run history. `--dry-run` reports the remaining totals without writing.

### Retention

Hourly (`:17`, one invocation; no extra crons): reap stuck runs, repair boards stranded far in the future, purge up to
`PURGE_JOBS_PER_RUN` (2,000) jobs closed over 14 days in D1 batches of ≤1,000 (each batch atomically deletes its page and
queues each distinct `jd_hash` still unreferenced into `blob_gc`; no R2 work), drain up to `BLOB_GC_PER_RUN` (3,000)
queued hashes older than 1 h (reference check via `jobs_jd_hash_idx`, read/delete/re-check, restore on the rare ingest
race, and repair a referenced-missing hash by clearing `source_hash`), prune run history (runs older than 30 days,
at most 1,000 per hourly pass), regroup duplicates (up to 4 pages), and upsert one `housekeeping_runs` row with a JSON summary of every step (outcome, error, counts, timing).
Duplicates are one canonical row (`dup_of`); the hidden-source rule is 14 days. The three knobs sit in
`apps/api/src/housekeeping.ts`. `writeCost` measures ~4.04 changed rows + 8 opened index entries per purged job (job row,
5 real job indexes, FTS trigger shadow rows, one `blob_gc` row + its primary-key index; partial indexes overcount), and GC
deletes the queue row at 1 row + 1 index entry — budget ~14 rows/job conservatively (~10–12 actual D1 rows) and tune the
purge rate to the month's 50M write allowance.

One-off maintenance (operator-run, ingest token; bounded pages per call, dry-run first):

```sh
tallo maintenance status
tallo maintenance purge --dry-run --pages 1          # preview closed >14d catch-up
tallo maintenance purge --pages 10 --limit 5000      # same code as hourly purge
tallo maintenance orphans --dry-run --pages 1        # jd/ unreferenced (queued to blob_gc)
tallo maintenance orphans --pages 100                # jd/ orphans -> blob_gc
tallo maintenance gc --dry-run --pages 1             # blob_gc hashes queued >1 h
tallo maintenance gc --pages 100                     # delete unreferenced descriptions
```

`orphans` lists `jd/` (1000-key pages) and queues unreferenced hashes to `blob_gc` (they wait the 1 h delay, then
`gc` or the hourly step deletes them). `--pages` defaults to 1, so pass enough pages for the backlog and re-run until
a dry run reports `seen: 0` / `nextCursor: null`. `tallo maintenance status` shows the persisted last hourly steps,
`blob_gc` backlog (ready/total), closed >14d backlog and regroup `checked_at` age/cursor.

## Status page

`https://tallo.nandan.fyi/status` shows catalog size (open jobs, boards, platforms), freshness (share of boards
listed in the last day and week) and per-platform health (boards, open jobs, 7-day listing share, failing
boards: `failure_count` > 0, failed runs since the last complete listing). The snapshot is computed by the API's hourly scheduled cron via `refreshSiteStats`, which refreshes boards, freshness
and health every 4 hours (about 30k rows read) and recounts the catalog (every open job, once, paged by id, about 1.5M
rows, about 16M rows read with its joins) daily, well inside the plan's 25B rows a month. A page view served from the edge HTML cache costs one Worker request and
no API or D1 work. On a miss, the web Worker asks the internal route `GET /v1/site-stats` (one row; refused on the
API's own host like the other public reads, not in `PUBLIC_PATHS`, `llms.txt` or OpenAPI; 503 until the first cron
run), keeps that JSON at the edge for an hour, renders the page and keeps the HTML at the edge for 12 hours
(`STATUS_HTML_TTL_SECONDS` in `apps/web/src/lib/status-cache.ts`) with `s-maxage` and `stale-while-revalidate`.
The page shows the snapshot's as-of time rather than relative labels, so a cached page stays true. A failed refresh
leaves the last row in place (logged as `job: "site-stats"`). To refresh by hand, post
`/v1/admin/site-stats/refresh` or run the scheduled cron from the dashboard. Change the numbers in
`packages/db/src/site-stats.ts`.

`GET /status.json` returns `asOf`, `boards`, freshness (`listed1d`, `listed7d`, `newestRunAt`) and health
(`failing`, `dead`) for `scripts/liveness.ts` and the daily `liveness` workflow. The workflow first checks
that `/`, `/llms.txt`, `/status`, `/v1/search?title=engineer&limit=1` and `/v1/openapi.json` answer 200; then
`liveness.ts` fails when fewer than 70% of boards listed in the last day (`LISTED_1D_FLOOR`), when the snapshot is
more than 6 hours old (`MAX_AGE_SECONDS`), or when the newest collection run is more than 24 hours old
(`RUN_MAX_AGE_SECONDS`). `status.json` shares the one-hour edge cache with the page and is not part of the `/v1`
public API.

## Weekly check (five minutes)

1. Has a sweep run recently? Boards are due daily (D24); `tallo sources` lists boards by last listing; run `tallo sync` if many are old.
2. `tallo maintenance status`: every hourly step should show `ok`; check the `blob_gc` backlog, closed >14d backlog
   and regroup age. If the purge backlog is large, pace `tallo maintenance purge` to the write budget. Run
   `tallo maintenance orphans --dry-run --pages 1` to see R2 leftovers; real runs are operator-only after the preview.
3. `wrangler d1 info tallo --json`: `rows_written_24h` and `database_size`. The Workers Paid plan includes 50M writes
   a month (about 1.6M a day), 25B reads and 5 GB of storage. With every board collected daily (D24), an unchanged or
   304 board is 1 Worker request and 7 D1 rows written including index entries; a changed board adds about 7 rows per
   changed posting and 9 per new one. A sustained day above 1.6M writes means a bulk re-fetch (a platform `version`
   bump or a fingerprint change), a large purge/gc catch-up, or a stuck retry loop: look at `runs` for repeated
   partials and `tallo maintenance status` for the step counts. For reads and 503s, check
   `wrangler d1 insights tallo --time-period 1d --sort-by reads` and `wrangler tail tallo-api` first.
4. `tallo sources --dead`: boards confirmed gone (a 404 on the board's own API) are removed from `sources/*.json` and
   retired with `tallo retire <platform:key>`; retired sources' run history is pruned 30 days later.

## Backup and restore

No scheduled D1 backups: D1 Time Travel (30 days) is the backup, with the bookmark recorded before each release.
`scripts/backup-d1.sh run` can take a manual full export of the real tables to `~/Backups/tallo/` (the FTS index is
derived: it is not exported; the newest 8 are kept).

Restore: record the current bookmark (`wrangler d1 time-travel info tallo --json`), then
`wrangler d1 time-travel restore tallo --bookmark <id>`. From an export: create a scratch D1, apply migrations, import the
SQL, then `INSERT INTO jobs_fts(jobs_fts) VALUES ('rebuild')`. Descriptions live in R2 and are not in the export.
The catalog can also be rebuilt by a full collection pass.

## Troubleshooting

- **Search returns 503 "Database busy".** D1 shed load. Retry after the `Retry-After` header; if it persists check
  `wrangler tail tallo-api`, `wrangler d1 insights tallo` and whether a bulk run is writing.
- **Nothing new is showing.** Check the menu-bar app (is the sweep running or paused?), then `tallo sources`.
- **A board keeps failing.** Read its last runs' issues (`GET /v1/runs` takes only `limit` and `attention`, not a
  board):
  `pnpm --filter @tallo/api exec wrangler d1 execute tallo --remote --command "SELECT status, datetime(started_at, 'unixepoch'), issues FROM runs WHERE source_id = '<platform:key>' ORDER BY started_at DESC LIMIT 5"`.
  `tallo verify` reproduces it. Do not probe Workday with curl: plain requests draw its bot check on the collector's
  IP, and the next requests from that IP are refused for minutes.
- **llms.txt is stale.** Deploy the web (`pnpm release`); it is prerendered at build time.

## Bounded verification

`tallo verify <source>` dry-runs a board at production pacing and writes nothing; `--full-list` reports listing
completeness. To exercise ingest, run `tallo sync --source <id> --concurrency 1` on one reviewed small board and read
its runs (the query under "A board keeps failing"). Never use partial runs to test closure against a real board; replay those cases with
fixtures.
