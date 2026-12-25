# Status (v1)

Tallo is a public, read-only job-search API and a small web search page. It collects postings from company
career boards, links to the employer's own application, and stores only facts the source states. Nothing per
person is stored. Design reasons: `docs/decisions.md`; operating: `docs/runbook.md`; platforms:
`docs/platforms.md`.

## Collection paths (all proven against the released API, 2026-12-24)

- **Mac menu-bar app (primary):** `apps/mac` keeps the sweep (`tallo sweep start`) running pass after pass,
  pausing on sleep, offline, heat and low battery. It collects every board, including `egress: local`; `tallo
  sync` still runs by hand. Unreadable or corrupt sweep files, failed settings/control writes and launch
  failures raise the problem banner and log (#383).
- **GitHub Actions (`sweep.yml`):** started by hand (`workflow_dispatch`), runs `tallo sync -p <platform>
  --shard i/n --skip-local-egress` in up to 20 parallel jobs on separate IPs. A board belongs to one shard and
  `--stale-hours` resumes where the last run stopped. Needs `TALLO_API_URL`, `TALLO_INGEST_TOKEN` and
  `TALLO_RUNNER_KEY`.
- **AWS daily sample canary:** supported, not primary. EventBridge dispatches at 08:00 UTC for up to 20 due
  cloud-eligible Ashby, Greenhouse and Lever boards (at most two slices each; DynamoDB claims, SQS, Lambda,
  Parquet compaction to R2 and dbt marts). Stays a minimal daily canary inside the AWS free tier; expected $0/month;
  measured 2026-12-24 via the Free Tier API (month forecast): DynamoDB RCU/WCU ~14% of 18,600 hrs, SQS ~101k of 1M
  requests, Lambda ~1.4k of 400k GB-s, alarms 1.4 of 10. Check with `aws freetier get-free-tier-usage`, not Cost
  Explorer (which charges per call). Switching off via `schedules_enabled = false`. Proven 19/20 complete plus one
  expected slice handoff.
- **Cloudflare cloud collector:** supported and tested, off (`COLLECT_ENABLED=0`, five-minute trigger not
  deployed). Parity check `pnpm parity` verified complete, seen 5, closed 0, identical facts.

Every active board is due daily (D24): `hot` is a priority label and `normal`/legacy `rare` also use the
one-day interval. Postings from a board that has not listed completely for 14 days are hidden from search.
Unchanged and not-modified boards finish through `POST /v1/runs/:id/sync` in the second call after start
(#384).

## Catalog (2026-12-24 22:20 UTC snapshot)

Open jobs 634,920 on 11,486 boards across 36 platforms. 10,216 boards (89%) listed in the last day and
10,235 (89%) in the last 7 days; 404 boards had recent failures, 0 partial runs, 0 retired boards. The
snapshot is served at `/status` and `/status.json`; catalog recount runs weekly. Best Buy was retired after this
snapshot (#385), leaving 35 platforms and 11,485 boards.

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
- **Raw packs removed (#373):** no raw source payloads are written or stored. Descriptions are gzip in R2
  (`jd/<sha256>`); D1 holds facts, an excerpt and hashes. The unused `runs.raw_key`/`runs.raw_uploaded` columns and
  `runs_pack_idx` were dropped in migration 0030 (#386), and the one-off `raw-packs` cleanup tool/route was removed.
- **Sweep lanes, budget and continuation (#380):** one lane per platform group (every registered platform
  belongs to exactly one lane, including `employer-sites`), adaptive AIMD per lane and per pod, Workday paced
  per host with a lane-wide cap, learned gaps capped. Eightfold tenants list through `/api/pcsx/search` pages
  (complete only when the pages end and distinct ids equal the reported count); Netflix paging is incomplete
  when ids/count are unstable. A board has a 90-minute wall-clock budget including listing; a budget partial
  that saved at least one posting with a complete listing finalizes `progressed` and continues at once (max
  12 per sweep), otherwise it backs off. The server accepts `progressed` only within 7 days of the last
  complete run (`SCHEDULE.continueWindow`). `health.partial` is on `/status` and `/status.json`; every
  partial path sends `listingComplete: false, seenIds: []`. Ingest keeps unchanged boards to two Worker
  requests and 10 D1 rows written including indexes (D24).
- **Cost posture:** every metric stays inside included allowances. Workers Paid $5 + domain; D1 and R2 stay
  within included allowances; $1 hard caps remain on the Workers and Durable Objects families (hitting one
  blocks usage until the next billing period); the AWS sample stays inside the AWS free tier, expected $0/month
  (measured 2026-12-24; check `aws freetier get-free-tier-usage`, not Cost Explorer). No AI
  runs in the product. Cuts kept: no raw packs, closed-job backlog capped via `jobs_closed_idx`, status
  snapshot every 4 h and weekly catalog recount, edge HTML cache, dropped unused `jobs_sort_at_idx`, logs
  only warnings/errors, edge-cached descriptions and longer public cache lifetimes, static `openapi.json`,
  bounded search (`SEARCH_RESULT_CAP` 300, `FTS_WINDOW` 10,000 candidates, `DATE_SORT_WINDOW` 50,000 for date
  sorts, burst and wide-search budgets on both API and web search page). Decisions: D22, D23.

## Next

Work and decisions live in GitHub issues; this is only the map. Open issues after v1:

- **#378** promote recurring `extras` to typed contract fields (needs version bumps on ~15 platforms, a full re-map
  of about 10M D1 row writes).
- **#365** iCIMS: re-check after 2026-12-29 when the provider outage is expected to end.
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
- **iCIMS provider outage since 2026-12-17 (#365):** iCIMS took its products offline (security incident; DNS
  wildcard withdrawn), so all 36 iCIMS boards fail. Boards are kept, not retired; restoration is expected no
  earlier than 2026-12-29. Re-probe after that and retire or move any board that does not return.
- **Qualcomm throttling (accepted limit):** the Eightfold PCSX search host never lets a full
  ~2,234-posting listing complete. Probed 2026-12-24: 429 on page 1 at 5 s spacing, and after a 60 s pause
  8 pages (80 rows) then 429 at `start=80` at 10 s spacing, with no `Retry-After` or rate-limit headers (body
  "Please try again later"). Fixed floor is 2.5 s; listings stay incomplete and never close postings.
  Postings hide after 14 days without a complete listing.
- **Best Buy retired (#385):** `jobs.bestbuy.com` and `careers.bestbuy.com` redirect (302) to BrassRing, an
  unsupported ATS, and the ServiceNow sitemap answers 403. The `bestbuy` platform and its board are removed;
  Best Buy Canada may be added as a Workday board if a valid tenant is found.
- **Oracle:** two boards (eeho, edel) end partial with "Short page": the finder's `TotalJobsCount` is higher
  than the rows any query returns (measured 2026-12-24: eeho 3,319 vs 3,317; edel 1,123 vs 1,122). Partial
  runs never close postings. Dollar General is split into 16 date/location/category sources under 10,000
  (`docs/platforms.md`); a partition that reports over the cap returns incomplete.
- **Rippling:** `ats.rippling.com` answers a Cloudflare challenge; the collector uses the public
  `api.rippling.com/platform/api/ats/v1` board JSON (robots.txt 404). The API states no work mode, so
  `workMode` is null and place labels stay location text. 231 boards are configured after screening; empty
  and unknown-404 boards were dropped.
- **Walmart / Microsoft / Starbucks first syncs:** large boards take multiple 90-minute budget partials
  (Walmart about 15,300 requests for its first sync, ~7% sitemap ids expired and reported `gone`; Microsoft and
  Starbucks fetch one detail per posting). Microsoft and Starbucks listings complete only if paced to the measured
  quota (Microsoft's search is a windowed quota: ≈1 request then 60–120 s recovery observed 2026-12-24; pace
  measurement in flight; see `docs/platforms.md`). Partial runs resume and never close postings.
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
