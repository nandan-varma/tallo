# Runbook

## Where things run

| Piece    | Where                                                                                     |
| -------- | ----------------------------------------------------------------------------------------- |
| Web      | Worker `tallo-web` at https://tallo.nandan.fyi (pages, public `/v1/*` proxy, `/llms.txt`) |
| API      | Worker `tallo-api` at https://tallo-api.nandan.fyi (ingest + admin; public reads refused) |
| Database | D1 `tallo` (001b036c-2e15-45c8-9284-edb9d374b849)                                         |
| Blobs    | R2 `tallo-blobs` (private): descriptions `jd/<sha256>`                                    |
| Queue    | `tallo-collect` (dead letters: `tallo-collect-dlq`), Durable Object `HostGate` (cloud collector, off) |
| Mac      | default collection, by hand (`tallo sync`) or the menu-bar sweep; no Mac scheduled jobs   |
| GitHub Actions | manual sharded `sweep.yml` sweeps on hosted runners (no schedule)                 |
| AWS      | daily sample canary (`infra/aws/README.md`); `schedules_enabled` switches it off          |

Secrets: API `INGEST_TOKEN` (Wrangler secret). The web has none. The runner reads `apps/runner/.env`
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

**Release order: API → runners/Lambdas.** Migrations apply before the API deploys (`pnpm release`); deploy API then
web, then update the Mac runner and redeploy the AWS Lambdas in the same window. New runners need
`POST /v1/runs/:id/sync` (D24) and the `progressed`/`continueWindow` behavior; an old API answers 404 on `/sync`,
so new clients cannot collect against it. Old runners against the new API keep working: `/v1/runs` start,
`/diff-or-finish`, `/diff` and `/finalize` remain with the same closure rules, start returns the stored validator,
and optional `applied`/`progressed` fields are absent-safe.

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

**Scheduled collection is off.** Collection runs on this Mac when asked (or from the menu-bar sweep); there are no
launchd jobs for scraping. The AWS daily sample canary and the Cloudflare cloud collector are supported paths with
their own off switches; the Cloudflare cloud collector is off (`COLLECT_ENABLED=0`) and its five-minute trigger is
not deployed. Every active board is due daily (D24). Postings from a board that has not listed completely for 14
days stop showing in search: keep the daily sweeps running, or a 14-day stop hides the catalog.

```sh
pnpm --filter @tallo/runner tallo register                      # after editing sources/*.json
pnpm --filter @tallo/runner tallo sync                          # every board not completed in the last 20 h
pnpm --filter @tallo/runner tallo sync -p greenhouse -n 20      # one platform, at most 20 boards
pnpm --filter @tallo/runner tallo sync --local-egress           # only the boards the cloud cannot reach
pnpm --filter @tallo/runner tallo sync --stale-hours 144        # skip boards done within 6 days (catch-up)
pnpm --filter @tallo/runner tallo verify greenhouse:stripe      # dry run: fields the mapper never reads
pnpm --filter @tallo/runner tallo abandon walmart:walmart       # release a stopped run's board now (due at once, not in 2 h)
```

`tallo verify` (and `discover`) pace every host at the sweep's fixed lane/platform limits, never faster than the
host policy (1 request/s for most Eightfold hosts, 2.5 s for Qualcomm), so a dry run cannot exceed production pacing. `sync` skips boards
completed within `--stale-hours`, so a rerun is cheap and a stopped sweep resumes where it left off.
Boards tagged `"egress": "local"` (the large single-host sites: Amazon, Apple, Ericsson, FedEx, Google, Meta,
Microsoft, Morgan Stanley, Netflix, Qualcomm, Starbucks, Walmart, UPS, AT&T, and four Workday tenants) are slow,
single-host platforms; they are only ever collected from the Mac.

**Full sweep: `tallo sweep`.** One process, one lane per platform group (greenhouse, lever, ashby, smartrecruiters,
workday, oracle-icims, small-ats, walmart, microsoft, starbucks, apple, meta, big-sites, employer-sites), up to 80 boards in flight in total, the Mac
kept awake (`caffeinate`). A freed slot goes to the least-served lane (fewest boards running for its concurrency). For a
single-host lane, `concurrency` is not what a source sees — `perHost` is, shared by the whole lane — it is how much
ingest the lane may overlap: a board costs ~7 API round trips, so a catalog lane is limited by round trips, not by the
source (Greenhouse 24, Lever and Ashby 16, SmartRecruiters 12, small ATS 20). Microsoft and Starbucks listings complete only if paced to the measured quota (Microsoft's search is a windowed quota, ≈1 request then 60–120 s recovery observed 2026-12-24; pace measurement in flight; see `docs/platforms.md`). Morgan Stanley/Ericsson floors run sequential at a fixed 1 request/s with no probing below; Qualcomm runs at a fixed 2.5 s (its search 429s aggressively even at that spacing on 2026-12-24). A board run has a 90 min wall-time budget (`BOARD_BUDGET_MS`, inside the 2 h run lease). A budget partial that applied at least one posting with a complete listing finalizes `progressed` and continues at once, up to 12 per sweep, with the server accepting `progressed` within 7 days of the last complete run (`SCHEDULE.continueWindow`). The sweep retries a budget stop at once without spending an attempt; large first syncs such as Starbucks resume across runs. An old API that does not return `FinalizeResult.progressed` does not accept progressing budget partials, so every budget partial counts as a failure and backs off; deploy the API before the runners. Workday runs up to 8 boards on distinct
pods under a lane-wide cap of 8 requests a second: it throttles the IP across its pods, so more pods at a steady rate
replace fewer boards on the busiest pods (D22); Oracle runs 8. Workday lane defaults are concurrency 8, perHost 2,
gap 250 ms and the lane-wide 8 req/s cap: do not raise concurrency or perHost — a 6×16 Workday run drew a Cloudflare
challenge from `wd3`. A multi-host lane's gap is every pod's floor,
so it never goes above a pod's own 30 s cap. Each lane has its own queue, host limiter and settings (concurrency, ceiling, perHost, gapMs,
paused, enabled), so a rate-limited host slows only its lane. The work list is computed once at start with the staleness
horizon fixed then (`--stale-hours`, default 20, and `--heavy-stale-hours` for the heavy lanes, default 48): never-synced
boards first, then the oldest completed run; boards done meanwhile are not repeated and boards that age out meanwhile
are not added. A board whose last run failed or was partial waits out the server's back-off (`nextDueAt`: 1, 3, 6 h,
then 24 h), and one that listed nothing for a week waits out the empty-board back-off.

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
(10 s cap) and exits 130; a hard kill leaves each run `running` for the 2 h lease, and without the abandon the board is
held that long. Released runs go partial with `stopped`, close nothing, do not count as a failure for the board and make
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

**Parallel runners on GitHub Actions.** `.github/workflows/sweep.yml` (started by hand: `gh workflow run sweep.yml -f platform=workday -f shards=12`) runs `tallo sync -p <platform> --shard i/n --skip-local-egress` as n parallel jobs, each on its own GitHub-hosted machine and IP, up to 6 hours each. A hash of the board id picks the shard, so each board is collected by one job, and `--stale-hours` makes a second dispatch resume where the first stopped. It needs the repository secrets `TALLO_API_URL`, `TALLO_INGEST_TOKEN` and `TALLO_RUNNER_KEY` (the key skips the zone's per-IP limit, as for the Mac; set them with `gh secret set`, never commit them). Boards with `egress: local` stay on the Mac. The runs write through the same API, so Cloudflare usage is the same as a Mac sweep.

**Cloud (supported, off).** The API Worker can collect a board itself: a queue consumer collects, maps and ingests it, and a
`HostGate` Durable Object spaces requests per host. `COLLECT_ENABLED` is `"0"`: the deployment has no five-minute
`*/5` trigger while the switch is off, and a scheduled tick returns immediately without touching D1, R2, Queue or the
Durable Object. To try a few boards once, name them (this works with the switch off):

```sh
curl -X POST -H "authorization: Bearer $TALLO_INGEST_TOKEN" -H 'content-type: application/json' \
  -d '{"sources":["greenhouse:stripe","lever:spotify"]}' https://tallo-api.nandan.fyi/v1/admin/collect
curl -H "authorization: Bearer $TALLO_INGEST_TOKEN" https://tallo-api.nandan.fyi/v1/admin/collect/status
```

To hand scheduled collection to the cloud, set `COLLECT_ENABLED` to `"1"` in `apps/api/wrangler.json`
and run `pnpm release`: the same switch adds the `*/5` cron trigger on deploy (`cloudflare.config.ts`), and the tick claims `COLLECT_BATCH` (40) due boards, daily per
board (`hot.json` is a priority label; every tier is daily), backing off 1 h, 3 h, 6 h, 24 h after a failure; consumer `max_concurrency` is 8. Set it back
to `"0"` and release to stop and remove the trigger. The trigger list is derived from `wrangler.json` at deploy time, so
changing the var only in the dashboard will not add or remove it. Update the config test that intentionally asserts the
current off state.

**AWS daily canary (supported).** The AWS stack stays a minimal daily sample canary within the AWS free tier:
EventBridge dispatches at 08:00 UTC for up to 20 due cloud-eligible Ashby/Greenhouse/Lever boards, and
`schedules_enabled` switches it off (`infra/aws/README.md`). Measured 2026-12-24 via the AWS Free Tier API (month
forecast): DynamoDB RCU/WCU ~14% of 18,600 hrs, SQS ~101k of 1M requests, Lambda ~1.4k of 400k GB-s, alarms 1.4 of
10; expected $0/month. Check usage with `aws freetier get-free-tier-usage`; do not use Cost Explorer, which charges
per call. The Mac runner and the AWS Lambda share one ingest client (`packages/collect/src/ingest-http.ts`).

**Change a mapper.** Bump that platform's `version`; the next sync of each board re-fetches and re-maps its postings.
Map snapshots fail `pnpm check` when a map output changes without a version bump, and `field-coverage.test.ts` fails
when a fixture field is neither mapped nor named in `IGNORED_FIELDS`.

### Dead boards

Three first-request 404s in a row mark a board dead (checked every 30 days; a complete listing revives it).
`tallo sources --dead` lists them. Boards confirmed gone are removed from `sources/*.json`.

### Hosts that refuse us

After 8 answers of 403 or 429 in a row with no success between (per host, or per pod for Workday and Oracle Cloud),
the HTTP layer stops asking that host for 5 minutes and fails its requests at once (`blocked`, with the wait in
`retryAfterMs`). Then one probe decides: a normal answer closes the breaker, another refusal reopens it for twice as
long, up to an hour. A blocked run is partial and closes nothing. This exists because an edge firewall (Starbucks'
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
`PURGE_JOBS_PER_RUN` (2,000) closed 30+ days jobs in D1 batches of ≤1,000 (each batch atomically deletes its page and
queues each distinct `jd_hash` still unreferenced into `blob_gc`; no R2 work), drain up to `BLOB_GC_PER_RUN` (3,000)
queued hashes older than 1 h (reference check via `jobs_jd_hash_idx`, read/delete/re-check, restore on the rare ingest
race, and repair a referenced-missing hash by clearing `source_hash`), prune run history (runs older than 30 days,
at most 1,000 per hourly pass), sweep up to `SCRATCH_PAGES_PER_RUN` R2 pages of
`work/` scratch older than 24 h whose run is not `running` (cursor kept in `scratch_state`), regroup duplicates (up to 4
pages), and upsert one `housekeeping_runs` row with a JSON summary of every step (outcome, error, counts, timing).
Duplicates are one canonical row (`dup_of`); the hidden-source rule is 14 days. The three knobs sit in
`apps/api/src/housekeeping.ts`. `writeCost` measures ~4.04 changed rows + 8 opened index entries per purged job (job row,
5 real job indexes, FTS trigger shadow rows, one `blob_gc` row + its primary-key index; partial indexes overcount), and GC
deletes the queue row at 1 row + 1 index entry — budget ~14 rows/job conservatively (~10–12 actual D1 rows) and tune the
purge rate to the month's 50M write allowance.

One-off maintenance (operator-run, ingest token; bounded pages per call, dry-run first):

```sh
tallo maintenance status
tallo maintenance purge --dry-run --pages 1          # preview closed >30d catch-up
tallo maintenance purge --pages 10 --limit 5000      # same code as hourly purge
tallo maintenance orphans --dry-run --pages 1        # jd/ unreferenced (queued to blob_gc)
tallo maintenance orphans --pages 100                # jd/ orphans -> blob_gc
tallo maintenance gc --dry-run --pages 1             # blob_gc hashes queued >1 h
tallo maintenance gc --pages 100                     # delete unreferenced descriptions
tallo maintenance scratch --dry-run --pages 1        # work/ older than 24 h, run not running
tallo maintenance scratch --pages 10
```

`orphans` lists `jd/` (1000-key pages) and queues unreferenced hashes to `blob_gc` (they wait the 1 h delay, then
`gc` or the hourly step deletes them). `--pages` defaults to 1, so pass enough pages for the backlog and re-run until
a dry run reports `seen: 0` / `nextCursor: null`. `tallo maintenance status` shows the persisted last hourly steps,
`blob_gc` backlog (ready/total), closed >30d backlog, scratch cursor, and regroup `checked_at` age/cursor.

## Status page

`https://tallo.nandan.fyi/status` shows catalog size (open jobs, boards, platforms), freshness (share of boards
listed in the last day and week) and per-platform health (boards, open jobs, 7-day listing share, failing and partial
boards). The snapshot is computed by the API's hourly scheduled cron via `refreshSiteStats`, which refreshes boards, freshness
and health every 4 hours (about 30k rows read) and recounts the catalog (every open job, once, paged by id, about 1.5M
rows) weekly. The daily history point uses the last catalog count between weekly recounts. That is roughly a tenth of
the earlier hourly/daily site-stats reads, well inside the plan's 25B rows a month. A page view served from the edge HTML cache costs one Worker request and
no API or D1 work. On a miss, the web Worker asks the internal route `GET /v1/site-stats` (one row; refused on the
API's own host like the other public reads, not in `PUBLIC_PATHS`, `llms.txt` or OpenAPI; 503 until the first cron
run), keeps that JSON at the edge for an hour, renders the page and keeps the HTML at the edge for 12 hours
(`STATUS_HTML_TTL_SECONDS` in `apps/web/src/lib/status-cache.ts`) with `s-maxage` and `stale-while-revalidate`.
The page shows the snapshot's as-of time rather than relative labels, so a cached page stays true. A failed refresh
leaves the last row in place (logged as `job: "site-stats"`). To refresh by hand, post
`/v1/admin/site-stats/refresh` or run the scheduled cron from the dashboard. Change the numbers in
`packages/db/src/site-stats.ts`.

`GET /status.json` returns `asOf`, `boards`, freshness (`listed1d`, `listed7d`, `newestRunAt`) and health
(`failing`, `partial`, `dead`) for `scripts/liveness.ts` and the daily `liveness` workflow. The workflow first checks
that `/`, `/llms.txt`, `/status`, `/v1/search?title=engineer&limit=1` and `/v1/openapi.json` answer 200; then
`liveness.ts` fails when fewer than 70% of boards listed in the last day (`LISTED_1D_FLOOR`), when the snapshot is
more than 6 hours old (`MAX_AGE_SECONDS`), or when the newest collection run is more than 24 hours old
(`RUN_MAX_AGE_SECONDS`). `status.json` shares the one-hour edge cache with the page and is not part of the `/v1`
public API.

## Weekly check (five minutes)

1. Has a sweep run recently? Boards are due daily (D24); `tallo sources` lists boards by last listing; run `tallo sync` if many are old.
2. `tallo maintenance status`: every hourly step should show `ok`; check the `blob_gc` backlog, closed >30d backlog,
   scratch cursor and regroup age. If the purge backlog is large, pace `tallo maintenance purge` to the write budget.
   Run `tallo maintenance orphans --dry-run --pages 1` and `tallo maintenance scratch --dry-run --pages 1` to see
   R2 leftovers; real runs are operator-only after the preview.
3. `wrangler d1 info tallo --json`: `rows_written_24h` and `database_size`. The Workers Paid plan includes 50M writes
   a month (about 1.6M a day) and 25B reads. With **every board collected daily** (D24), a no-change board costs 2
   Worker requests and 10 D1 rows written including index entries (start: source update 1 + running run insert 5;
   finish: source update 3 + run update 1); changed runs add changed-postings writes (~7 rows per changed posting,
   ~9 per new posting). Against `origin/main` today that is the same 2 requests and 10 rows written, with 9 instead of
   13 D1 statements for a full unchanged listing (7 instead of 10 for a 304). At paid overage rates (D1 rows written
   $1/M, reads $0.001/M, storage $0.75/GB-mo; Workers requests $0.30/M, CPU $0.02/M ms; R2 Class A $4.50/M, Class B
   $0.36/M) the modelled daily-schedule collection is about **$14.9/month before and $14.7/month after these cuts**
   (11.5k boards/day, 3 changed/new postings per board/day, 2.7GB D1; D1 writes $11.11 unchanged, requests $0.26
   unchanged, reads $0.45 → $0.21, storage $2.02 unchanged), far inside the included allowances. A sustained day above
   1.6M writes means a bulk re-fetch (a platform `version` bump, as #354 caused), a large purge/gc catch-up, or a
   stuck retry loop: look at `runs` for repeated partials and `tallo maintenance status` for the step counts. If 503s
   return, ingest now makes fewer, smaller reads per board (D24); check
   `wrangler d1 insights tallo --timePeriod 1d --sort-by time` and `wrangler tail tallo-api` first.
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
  `wrangler tail`, `GET /v1/admin/collect/status` and whether a bulk run is writing.
- **Nothing new is showing.** Run `tallo sync` (nothing is scheduled), then `tallo sources`.
- **A board keeps failing.** `GET /v1/runs?source=<platform:key>` (ingest token) for its issues; `tallo verify` reproduces it.
- **llms.txt is stale.** Deploy the web (`pnpm release`); it is prerendered at build time.

## Collection cleanup and bounded verification

The Mac and cloud use the same engine and current ingest contract. Cloud scheduling stays off; a named admin collection still works. `tallo sync` uses platform host policy unless explicitly overridden. Sweep lanes retain measured adaptive overrides; cloud HostGate coordinates request gaps across invocations. HTTP retries are short request retries; sweep deferral and cloud queue delivery handle board attempts; durable due times choose when to revisit boards.

For a bounded check, choose one reviewed small board, run `tallo sync --source <id> --threads 0 --concurrency 1`, then enqueue only that source using the named cloud command above. `pnpm parity [source-id [count]]` does both and the comparison (default `lever:15five`, 4 postings). Compare `GET /v1/runs?source=<id>` and the board's stored postings after both complete. Keep automated collection off. Never use partial runs to test closure against a real board; replay those cases with fixtures.
