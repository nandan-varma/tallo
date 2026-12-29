# Status (v1)

Tallo is a public, read-only job-search API and a small web search page. It collects postings from company
career boards, links to the employer's own application, and stores only facts the source states. Nothing per
person is stored. Design reasons: `docs/decisions.md`; operating: `docs/runbook.md`; platforms:
`docs/platforms.md`.

## Collection (v1 shape, 2026-12-24; architecture and diagrams in `docs/architecture.md`)

- **Mac menu-bar app (the collector):** `apps/mac` keeps `tallo sweep` running, pausing on sleep,
  offline, heat and low battery. A running sweep tops up idle lanes with boards that came due (2026-12-28: one
  fixed-list pass had run 73 hours behind the Workday lane, leaving 97% of boards 3-7 days old). It collects every board; `tallo sync` runs by hand. Unreadable or corrupt sweep
  files, failed settings/control writes and launch failures raise the problem banner and log (#383).
- **AWS canary:** one Lambda a day (08:00 UTC) claims up to 20 due Ashby, Greenhouse and Lever boards and alarms by
  email if any fails. Inside the AWS free tier; `schedules_enabled = false` switches it off (`infra/aws/README.md`).
- **Removed (D28):** the Cloudflare cloud collector (queue, Durable Object, cron), the GitHub Actions sweeps, the
  AWS SQS/DynamoDB/Parquet lake and dbt project, the sliced engine path and its scratch GC.

Every active board is due daily (D24). An unchanged board, a 304 or a failed listing costs one ingest call
(`POST /v1/runs` after listing: 1 Worker request, 7 D1 rows written). Collectors renew all their runs' leases in one
heartbeat request every 5 minutes; a silent run is reaped after 30 minutes. Pacing is the only limit on a run (6 h
cap, a 10-requests-per-changed-posting loop guard). Postings from a board that has not listed completely for 14
days are hidden from search.

## Catalog (2026-12-25 10:51 UTC snapshot)

Open jobs 634,920 on 11,488 boards across 35 platforms. 11,401 boards (99%) listed in the last 7 days and 1,525
in the last day: the snapshot fell between sweep passes, after the sweep was stopped for the release (the previous
day's figure was 10,216, 89%). 114 boards have failed runs since their last complete listing; 0 dead. The snapshot
is served at `/status` and `/status.json`; the catalog recount runs daily (#401). The orphan boards `gem:durin`
and `bestbuy:jobs.bestbuy.com` were retired from the catalog on 2026-12-25.

## What is settled

- **Facts-only (#354):** the database stores only what sources state. No text-derived place, pay, work mode,
  department or seniority; work modes come from per-source exact label vocabularies (multi-mode or negated
  labels stay null with the stated label kept in `extras`); pay keeps the stated text and interval; dates use
  strict format parsers; completeness is explicit (a source that cannot finish listing never closes jobs).
  `packages/platforms/test/facts-only.test.ts` guards the rules, and `map-snapshots.test.ts` fails CI when a
  platform's map output changes without a version bump. A bump re-fetches and re-maps that platform on the
  next sync.
- **Field coverage (#357):** every registered platform exports `IGNORED_FIELDS` with a reason for each field
  it does not map. `packages/platforms/test/field-coverage.test.ts` fails when a fixture carries a field that
  is neither mapped nor ignored. `tallo verify` reports unread fields and unread positional slots.
  Structured facts with no typed contract field are stored verbatim in `extras`.
- **Raw packs removed (#373):** no raw source payloads are stored in Cloudflare. The Mac runner keeps posting details
  in a local SQLite cache so a version bump re-maps without re-fetching (D29). Descriptions are gzip in R2
  (`jd/<sha256>`); D1 holds facts, an excerpt and hashes. The unused `runs.raw_key`/`runs.raw_uploaded` columns and
  `runs_pack_idx` were dropped in migration 0030 (#386), and the one-off `raw-packs` cleanup tool/route was removed.
- **Sweep lanes and continuation (#380, D28):** one lane per platform group (every registered platform belongs
  to exactly one lane, including `employer-sites`), adaptive AIMD per lane and per pod, Workday paced per host with
  a lane-wide cap, learned gaps capped. A run that yields at its 6-hour limit after applying postings from a complete
  listing finalizes `progressed` and continues at once; the server accepts `progressed` only within 7 days of the
  last complete run (`SCHEDULE.continueWindow`). A board past 20 minutes stops holding its lane's slot. Eightfold
  tenants list from the sitemap plus the newest search page (#392). Netflix paging is incomplete when ids/count are
  unstable. Every partial path sends `listingComplete: false, seenIds: []`. Structural truncations (Radancy's
  sitemap cap, Phenom's and Oracle's offset caps) are non-retryable, so a pass does not retry them (#399).
- **Duplicate groups (#398):** finalize regroups every row its run wrote since it started (a run can apply for
  hours), the reaper regroups rows of runs that never finalize (10 boards a call), and the hourly incremental pass
  judges board freshness at the current time, as finalize does.
- **Search page:** page 2+ cursors are bound to the proxy's normalized query; a refused search answers 400 with the
  API's reason, a rate-limited one 429, a failure 503, all `no-store` (#398). A country filter says how many
  matches it left out for stating no country.
- **Cost posture:** every metric stays inside included allowances. Workers Paid $5 + domain; D1 and R2 stay
  within included allowances; spend caps stay on (hitting one blocks usage until the next billing
  period); nothing idles at a cost (no Durable Objects, queues or polling, D28); the AWS sample stays inside the AWS free tier, expected $0/month
  (measured 2026-12-24; check `aws freetier get-free-tier-usage`, not Cost Explorer). No AI
  runs in the product. Cuts kept: no raw packs, closed-job backlog capped via `jobs_closed_idx`, status
  snapshot every 4 h and daily catalog recount (about 16M rows read a day), edge HTML cache, dropped unused `jobs_sort_at_idx`, logs
  only warnings/errors, edge-cached descriptions and longer public cache lifetimes, static `openapi.json`,
  bounded search (`SEARCH_RESULT_CAP` 300, `FTS_WINDOW` 10,000 candidates, `DATE_SORT_WINDOW` 50,000 for date
  sorts, burst and wide-search budgets on both API and web search page), description reference checks as one
  EXISTS probe per hash (#400; the ingest check had read about 21M rows a day). Decisions: D22, D23.

## Next

Work and decisions live in GitHub issues; this is only the map. Open issues after v1:

- **#378** promote recurring `extras` to typed contract fields (needs version bumps on ~15 platforms, a full re-map
  of about 10M D1 row writes).
- **#365** iCIMS: re-check after 2026-12-29 when the provider outage is expected to end.
- **Hourly regroup lag:** the incremental pass had not finished in 187 hours (2026-12-24). #398 removed the two
  causes found (finalize regrouped only the last 3 hours of a run's writes; the pass judged freshness from its
  start time). Re-measure `regroup_state.checked_at` after a few days before changing its page cap.
- **#396** Workday hosts refusing bursts (wd1/wd3/wd5): pace per host further; 35 boards fail on it.
- **#389** Siemens: partitioned Avature collector (country/state partitions needed; deferred after v1).
- **#269** apps/web to TypeScript 7 when Astro's checker supports it.
- **#367** Mac app tests in CI when macOS 27 runners are available.

## Known limits (accepted)

- Search lists at most 300 results per query (`SEARCH_RESULT_CAP`); refine the query rather than page deeper.
  Date sorts read the newest 50,000 matches (`DATE_SORT_WINDOW`); relevance ranks at most 10,000 index
  entries and keeps the best 2,000 visible. Cursors are bound to the whole query.
- `countryCode`, `postedAt`, pay and work mode are null where the source states nothing; they are never
  inferred. A country filter reports `excludedNoCountry` for matches it left out because the source stated
  only free-text places.
- **Gem provider outage 2026-12-24 to about 2026-12-28:** `api.gem.com` answered a Heroku 503, so 165 of 169 Gem
  boards failed. It answers again (2026-12-28 16:20 PT); the boards recover on their next runs. `gem:superblocks` now
  answers 404 (board gone; retire it if it stays so).
- **Workday pace (2026-12-25):** after ~29,000 requests in 9 hours at 8 requests a second, Workday answered every wd
  pod from the collector's IP with a 429 "Security Check"; it lifted minutes after the lane paused. The lane now runs
  3 boards, one request per pod every 750 ms, under 3 a second. Plain curl from that IP still draws Cloudflare
  challenges; do not probe Workday with curl.
- **Netflix and Microsoft stay incomplete:** both list from the sitemap plus the first search page, but neither
  search is ordered by creation (Netflix ignores `sort_by`; Microsoft's `timestamp` is the posted date, and reposted
  roles lead it), so the first page cannot prove the sitemap misses nothing. Nothing of theirs closes, and
  their postings hide from search 14 days after the board last listed (Netflix last listed 2026-11-22 and is
  hidden; Microsoft last listed 2026-12-24), unless a creation-ordered source is found.
- **iCIMS provider outage since 2026-12-17 (#365):** iCIMS took its products offline (security incident; DNS
  wildcard withdrawn), so all 36 iCIMS boards fail. Boards are kept, not retired; restoration is expected no
  earlier than 2026-12-29 (still no address record on 2026-12-28). Re-probe after that and retire or move any board that does not return.
- **Eightfold completeness depends on one search request (#392):** a board is complete only when its sitemap
  plus newest search page match the reported count exactly. Qualcomm's search host refuses bursts (429, no
  `Retry-After`), and a sitemap that lags by more than a page of new postings leaves a run incomplete; incomplete
  runs never close postings, and a board hides after 14 days without a complete listing.
- **Best Buy retired (#385):** `jobs.bestbuy.com` and `careers.bestbuy.com` redirect (302) to BrassRing, an
  unsupported ATS, and the ServiceNow sitemap answers 403. The `bestbuy` platform and its board are removed;
  Best Buy Canada may be added as a Workday board if a valid tenant is found.
- **Oracle:** many tenants' `TotalJobsCount` is 1 to 5 rows above what the finder lists in any order. A short
  board is read once more oldest first at 199 a page and counts as complete when the passes cover the count
  under one count, or list the same set at most 1% short (#399; `docs/platforms.md`). Lifepoint duplicates two
  rows and is now complete; Marriott is split into two organization-facet groups and AutoZone into three date
  windows, each under 10,000 (`docs/platforms.md`). A partition that reports over the cap returns incomplete.
- **Rippling:** `ats.rippling.com` answers a Cloudflare challenge; the collector uses the public
  `api.rippling.com/platform/api/ats/v1` board JSON (robots.txt 404). The API states no work mode, so
  `workMode` is null and place labels stay location text. 231 boards are configured after screening; empty
  and unknown-404 boards were dropped.
- **Large first syncs:** Walmart (about 15,300 requests; ~7% of sitemap ids expired and reported `gone`) and
  Starbucks (~21,200 details at 1 request/s) take more than one 6-hour run; each run yields `progressed` and the
  next continues at once. Partial runs never close postings.
- **Other accepted non-collectors:** Uber's careers API path is disallowed by robots.txt (`*/api/`), HirePro
  needs a captcha, Tesla needs a managed browser for Akamai Bot Manager, TSMC answers 403 to a plain client
  (Cloudflare TLS-fingerprint gate), VMware has no board after Broadcom, and HiringCafe is an aggregator, not
  an employer. Candidate sites researched but not built (endpoints and caveats in
  `docs/candidates-from-everyrole.md`): Capgemini (public JSON API; no posted date, localized contract labels,
  no work mode or pay), Wells Fargo (server-rendered HTML list + JSON-LD, 100+ pages), Infosys (Algolia query;
  detail pages behind an Akamai WAF), Cisco/Splunk (careers.cisco.com is Phenom TXM whose search API answers
  "Tenant not identified" anonymously; sitemap only, and Splunk roles are Cisco requisitions), Atlassian (one
  public JSON endpoint, ~290–340 rows, full descriptions; iCIMS underneath), Siemens (Avature HTML, ~340 list +
  ~2,000 detail pages; host caps offset at 2,000 and needs country/state partitioning; #389).
- **apps/web stays on TypeScript 6 (#269):** `astro check` refuses TypeScript 7 (`@astrojs/check` 0.9.12
  peers `^5 || ^6`); every other package typechecks on TypeScript 7.1.2. Revisit when `@astrojs/check`
  supports 7 or `@astrojs/ts-content-mapper` ships stable without a prerelease `@emnapi` requirement.
- **Mac app tests in CI (#367):** the app target requires macOS 27; GitHub-hosted runners are on macOS 26.7,
  so `mac.yml` runs only the Swift package tests. App tests run locally (`helpers xcode test apps/mac`) until
  runner images ship macOS 27.
- **Typed-field promotion after v1 (#378):** recurring structured facts without a typed contract field stay
  verbatim in `extras` (postal code, street address, region code, coordinates, employment type code,
  `createdAt`, shift, education level, language, skills, organization, applicant location regions,
  `directApply`). Promotion needs version bumps on ~15 platforms and a full re-map (~10M D1 row writes).
