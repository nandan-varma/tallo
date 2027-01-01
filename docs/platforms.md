# Platform status

Tracked in git on purpose (not in the database). Update when a platform or its sources change.
Source counts: `pnpm --filter @tallo/runner tallo sources`.
Sites with a known public endpoint that Tallo does not collect yet: `docs/candidates-from-everyrole.md`.

Tiers are priority: 1 = main public JSON ATSs and large employer career sites; 2 = Workday (large employers, hard
pagination); 3 = long-tail ATSs and company sites; 4 = Eightfold PCSX sites (Microsoft, Starbucks, Qualcomm,
Morgan Stanley, Ericsson). Versions match the `version` in `packages/platforms/src/<platform>/index.ts`; the
Eightfold tenants share the `eightfold` factory version.

| Platform | Tier | Version | Status | Detail call | Notes |
| --- | --- | --- | --- | --- | --- |
| amazon | 3 | 4 | shipped, live-verified | no (list has descriptions and structured locations) | `www.amazon.jobs/en/search.json` public search JSON, 100 rows a page; unknown/extra shape is a schema error. A query whose `hits` reaches the 10,000 cap is never complete; `params.category` narrows via Amazon's structured category facet. Only the `amazon` board is configured, `egress: local`. |
| apple | 3 | 4 | shipped, live-verified | yes (description, qualifications, Pay & Benefits prose) | `POST /api/v1/search` (20 a page) + `GET /api/v1/jobDetails/<id>`; 6,474 postings / 324 pages measured 2026-11-21. Detail is one request per changed posting; no typed pay band (Pay & Benefits is prose in a footer). Total changes or repeated pages report incomplete. The search row of a `PIPE-` posting states `postDateInGMT` as the request time (changes every call), so the fingerprint drops it. |
| ashby | 1 | 4 | shipped, live-verified | no | pay components from `compensation`; ETag conditional listing (304 skips the run). |
| bamboohr | 3 | 4 | shipped, live-verified | yes (description, date) | `<key>.bamboohr.com/careers/list` + `/{id}/detail`; unknown tenant 302s (error), empty board is authoritative; pay is free text so kept in `extras.compensationText`, untyped. |
| breezy | 3 | 4 | shipped, live-verified | only when the feed row states a salary (job page JSON-LD) | `<key>.breezy.hr/json?verbose=true` feed includes the description (plain `/json` does not); detail fetches the job page only for structured pay (`baseSalary`); unknown portal is 404. Not shipped: Comeet (per-company token), JazzHR/Join/Homerun/Paylocity (HTML or session only, no public JSON). |
| ericsson | 4 | 6 | shipped, live-verified (472/472 complete, 2026-12-24) | yes (description, `position_details`) | Eightfold PCSX at `jobs.ericsson.com`, the shared `eightfold` factory; key `ericsson.com`. robots.txt allows `/careers` and `/api/pcsx`. Listing (#392): the sitemap `/careers/sitemap.xml?domain=<key>` (every open posting with its `lastmod`) plus the newest search page (`/api/pcsx/search?start=0&sort_by=timestamp`: the reported count and postings too new for the sitemap), two requests; complete only when the distinct ids equal the count exactly and the page shares a posting with the sitemap (or holds the whole board), so a sitemap that still lists closed postings or lags by more than a page stays incomplete. A failed search page still lists the sitemap, incomplete; a failed sitemap fails the run. The fingerprint is `lastmod`; `position_details` is fetched for changed postings only. Each place's country code is the ISO code ending its `standardizedLocations` entry (`Sydney, NSW, AU`), paired entry for entry with `locations`. Fixed 1 request/s. The direct SuccessFactors apply URL (`positionUserActions.applyAction.applyUrl`) is mapped to `applyUrl` and the listing `efcustomTextJobfuntionAdvancefilterpcs` to `extras.jobFunction`. |
| fedex | 1 | 2 | shipped, dry-run verified (5 postings) | yes (job page JSON-LD + apply link) | `careers.fedex.com` (robots allows everything, no public list API). The listing is the two canonical English sitemaps, a reviewed fixed set: `sitemap-a0a4453b-en.xml` (US and Canada, 2,980 postings) and `sitemap-c84076ce-en.xml` (rest of the world, 1,538); the other locale sitemaps repeat the same postings (checked on fr-ca, de-de, pt-br), so they are not read. Detail is the job page `JobPosting` JSON-LD (read from the script body, which carries `&quot;` entities) and `a.apply-button`, the employer's Paradox or Workday application. The sitemap `lastmod` equals the posting date and is dropped, so a changed posting is not re-fetched until `version` is bumped. A 404 page is a gone posting. About 4,500 pages of ~150 KB, so `egress: local`. Pay is not stated in the JSON-LD. |
| gem | 3 | 3 | shipped, live-verified | no (list has description) | one GET `api.gem.com/job_board/v0/<key>/job_posts/`; unknown board is 404, empty is authoritative; department/offices extras, `location_type` and `createdAt` kept in extras; no pay field; a key may start with `-`. |
| goldman | 3 | 2 | shipped, live-verified | no (list has description HTML and pay band) | `POST api-higher.gs.com/gateway/api/v1/graphql` `roleSearch` (the public gateway behind higher.gs.com, 250 a page); 933 roles / 4 requests measured. `higher.gs.com` robots.txt allows only `/roles/`; the gateway host publishes no robots.txt. Pay bands carry no interval, so it stays `unknown`. `createdDate` is deliberately ignored: it is the gateway's refresh time, not a fact about the role (the fingerprint drops it). |
| google | 3 | 4 | shipped, live-verified | no (results page has full descriptions) | Public results page's `AF_initDataCallback` `ds:1` payload, 20 postings a page; 3,015 postings / 151 pages measured 2026-11-21. Positional records (no field names); overview, responsibilities and qualifications inline; locations carry postal code, region and country hints; company and locale go to extras. Total changes or repeated pages report incomplete. Only slots whose meaning is pinned by fixtures are mapped; ignored positional slots (`listing[5]`, `[6]`, `[11]`–`[14]`, `[16]`, `[17]`, `[19]`, `[20]`) leave `postedAt`, `requisitionId` and `targetLevel` unset. |
| greenhouse | 1 | 5 | shipped, live-verified | no (pay ranges in the listing) | EU host via `params.region`; `?content=true&pay_transparency=true` returns pay ranges in the listing, so there is no per-posting detail call; metadata work-mode labels are matched by the shared exact vocabulary; ETag conditional listing. |
| ibm | 3 | 3 | shipped, live-verified | no (index rows carry the full body) | `POST www-api.ibm.com/search/api/v2` (the careers search index, 100 a page, `from` capped at 10,000), sorted by `dcdate` then `_id`; 5,762 postings / 58 requests measured. `careers.ibm.com` job pages answer a browser challenge (202, empty) and are only linked, never fetched. `_source` is a field whitelist; `listing._id`, `_index`, `_score`, `sort[]` and `field_text_01` are ignored. |
| icims | 3 | 7 | shipped, seeded; provider outage since 2026-12-17 (#365) | yes for portals; no for Jibe | Portal HTML and JSON-LD; six explicit Jibe hosts (`params.jibeHost`). Empty listings are not authoritative. Structured JSON-LD is preferred where it exists: `occupationalCategory` as department, `employmentType`, and each `jobLocation` address (the card's labelled Job Locations text is only a fallback when the page states no address). The card's Job ID field is the only portal requisition id; no posting-id fallback. All 36 boards fail during the iCIMS outage; keep and re-probe after 2026-12-29. |
| jobvite | 3 | 4 | shipped, seeded | no | Public XML feed, full descriptions; shared host limited to one request per 3 seconds. Empty feeds are not authoritative. Personal/internal feed fields (`agency_x0020_access`, `hiring_x0020_manager`, `referral_x0020_bonus`, etc.) are ignored. |
| lever | 1 | 4 | shipped, live-verified | no | `salaryRange` mapped when present; unknown board is 404, so an empty list is authoritative; `params.region` selects `api.eu.lever.co`. ETag is sent but not honored, so no conditional listing. |
| meta | 3 | 3 | shipped, live-verified | yes (job page JSON-LD + preloaded detail) | Anonymous Relay search (one response, the site paginates in the browser) plus the public job page; `params.teams` is the site's structured team filter and needs a distinct source key. Completeness is explicit: only `extensions.is_final === true` is complete (an absent/false flag reports incomplete, never closes jobs); no round-number cap guess. Pay comes from `public_compensation`: the stated text is kept verbatim with interval `unknown`, and no number, currency or interval is parsed from it or guessed from `country_code`. No department, pay, work mode or dates are parsed from text. Robot notice on the host asks for written permission before automated collection; collect gently. |
| microsoft | 4 | 6 | shipped, live-verified (sitemap 1,975, 2026-12-24) | yes (description, `position_details`) | Eightfold PCSX at `apply.careers.microsoft.com`, shared `eightfold` factory; key `microsoft.com`. Listing (#392): the sitemap `/careers/sitemap.xml?domain=<key>` (every open posting with its `lastmod`) plus the newest search page (`/api/pcsx/search?start=0&sort_by=timestamp`: the reported count and postings too new for the sitemap), two requests; complete only when the distinct ids equal the count exactly and the page shares a posting with the sitemap (or holds the whole board), so a sitemap that still lists closed postings or lags by more than a page stays incomplete. A failed search page still lists the sitemap, incomplete; a failed sitemap fails the run. The fingerprint is `lastmod`; `position_details` is fetched for changed postings only. Each place's country code is the ISO code ending its `standardizedLocations` entry (`Sydney, NSW, AU`), paired entry for entry with `locations`. A live check on 2026-12-25 showed `sort_by=timestamp` orders by `postedTs` (posted date, moved by a repost), not `creationTs` (which the sitemap `lastmod` tracks), so extra sitemap-only ids cannot be accepted; Microsoft stays incomplete (1,976 distinct vs 1,955 reported). The search quota is about 3 requests per 2 minutes with no `Retry-After` (measured 2026-12-24), which is why the listing no longer pages search. Fixed 1 request/s. Direct apply URL mapped to `applyUrl`. `egress: local`. |
| morganstanley | 4 | 6 | shipped, live-verified (981/981 complete, 2026-12-24) | yes (description, `position_details`) | Eightfold PCSX at `morganstanley.eightfold.ai`, shared `eightfold` factory; key `morganstanley.com`. robots.txt allows `/careers` and `/api/pcsx`. Listing (#392): the sitemap `/careers/sitemap.xml?domain=<key>` (every open posting with its `lastmod`) plus the newest search page (`/api/pcsx/search?start=0&sort_by=timestamp`: the reported count and postings too new for the sitemap), two requests; complete only when the distinct ids equal the count exactly and the page shares a posting with the sitemap (or holds the whole board), so a sitemap that still lists closed postings or lags by more than a page stays incomplete. A failed search page still lists the sitemap, incomplete; a failed sitemap fails the run. The fingerprint is `lastmod`; `position_details` is fetched for changed postings only. Each place's country code is the ISO code ending its `standardizedLocations` entry (`Sydney, NSW, AU`), paired entry for entry with `locations`. Fixed 1 request/s. The direct Workday apply URL (`positionUserActions.applyAction.applyUrl`) is mapped to `applyUrl`, `efcustomTextTextTimeType` to `employmentType` and `efcustomTextPcsPostingJobLevel` to `extras.jobLevel`. |
| netflix | 3 | 3 | shipped, incomplete until a newest sort exists (sitemap 453, 2026-12-25) | yes (description, structured custom fields) | Dedicated Eightfold board at `explore.jobs.netflix.net`; key fixed `netflix.com`. Listing: the site sitemap `/careers/sitemap.xml?domain=netflix.com` (every open posting with its `lastmod`) plus the first apply search page `/api/apply/v2/jobs?domain=netflix.com&start=0&num=10` (the reported count and ten rows), two requests. On 2026-12-25 `sort_by=timestamp` and `sort_by=relevance` returned the same rows and order as no sort, with a 2024-07-23-created row ahead of 2026-12-22 rows, so the first page cannot bound the sitemap lag; it is complete only when the page holds the whole board (`positions` size equals the count), and a board over ten postings stays incomplete. A zero count with sitemap entries stays incomplete; a failed search page still lists the sitemap, incomplete. Paging reordered under the run (repeated ids) and hit 429 (also at start 10 on 2026-12-25), so it is not a safe fallback. The fingerprint is `lastmod`; details are fetched for changed postings only. Detail `GET /api/apply/v2/jobs/<id>?domain=netflix.com` adds `job_description` and `custom_JD.data_fields` (`job_req_id`, `posting_date`, `team`, `work_type`, `requisition_type`); 404 is `PostingGone`. Canonical URL is the employer's application page. No structured pay (stated in description only). |
| oraclecloud | 3 | 5 | shipped, live-verified | yes (description, dates) | `siteNumber` (+`sitePath`), `defaultSite: true` on host default; 10k cap, see below. |
| personio | 3 | 3 | shipped, live-verified | only for postings lacking a description | one XML feed per board (`<key>.jobs.personio.de/xml`); `salaryInformation` and `yearsOfExperience` bands mapped; empty feed is not authoritative; seen below. |
| phenom | 1 | 3 | shipped, dry-run verified (5 postings) | yes (job page JSON-LD, description only) | Phenom career sites: 7 configured boards (`www.jobs-ups.com` UPS, `careers.rtx.com` RTX, `careers.usbank.com` U.S. Bank, `careers.honda.com` Honda, `careers.united.com` United Airlines, `jobs.bechtel.com` Bechtel, `www.yelp.careers` Yelp); key = host, `params.path` (default `us/en`) and `params.lang` (default `en_us`), UPS `egress: local`. Listing is `POST /widgets` (`refineSearch`, up to 500 rows per page, 10,000-offset cap; reads its three sort orders until the union reaches one unchanged `totalHits`) the site's search page makes; robots.txt allows it. Listing row maps apply link, category, employment type, locations, posted date; `openingPayRate` text kept in extras, not parsed. Detail is the job page JSON-LD; when the JobPosting script is present but empty (United's newer Workday-backed postings), only the public `description` is picked from the embedded requisition record (`phApp.ddo.jobDetail`; its internal HR fields naming people are never returned or stored). 404/410 is a gone posting. `ml_*` fields and `badge` are dropped from the fingerprint. |
| pinpoint | 3 | 4 | shipped, live-verified | no (list has the ad) | one GET `<key>.pinpointhq.com/postings.json` (not paged: 281 postings in one answer); structured pay when `compensation_visible`; unknown tenant is 404; employment type code, street/postal/location details and custom group kept in extras. |
| qualcomm | 4 | 6 | shipped, live-verified (sitemap; search 429 on 2026-12-24) | yes (description, `position_details`) | Eightfold PCSX at `careers.qualcomm.com`, the shared `eightfold` factory; key `qualcomm.com`. robots.txt allows `/careers` and `/api/pcsx`. Listing (#392): the sitemap `/careers/sitemap.xml?domain=<key>` (every open posting with its `lastmod`) plus the newest search page (`/api/pcsx/search?start=0&sort_by=timestamp`: the reported count and postings too new for the sitemap), two requests; complete only when the distinct ids equal the count exactly and the page shares a posting with the sitemap (or holds the whole board), so a sitemap that still lists closed postings or lags by more than a page stays incomplete. A failed search page still lists the sitemap, incomplete; a failed sitemap fails the run. The fingerprint is `lastmod`; `position_details` is fetched for changed postings only. Each place's country code is the ISO code ending its `standardizedLocations` entry (`Sydney, NSW, AU`), paired entry for entry with `locations`. Its search host refuses bursts (429 with no `Retry-After`, body `Please try again later`; about one request per 4 minutes after a burst), so the one search request a run makes is what decides completeness. Fixed 2.5 s between requests. |
| radancy | 1 | 2 | shipped, live-verified | yes (job page JSON-LD + apply link) | Radancy TalentBrew sites (8 boards: AT&T, Walgreens, Kaiser Permanente, Charles Schwab, L3Harris, NetApp, Synopsys, UnitedHealth Group; key = host). `/search-jobs/` is disallowed by robots.txt, so the listing is `sitemap.xml` (`/job/<city>/<slug>/<org>/<id>`, ids only; its `lastmod` is the build time and is dropped) and the detail is the job page (`JobPosting` JSON-LD, `a.job-apply[data-apply-url]` is the employer's own application). A sitemap is capped at 500 postings and has no index, partitions or paging (Walgreens: `?p=2` is ignored), so a site over the cap uses `params.searchPath` (`/en/search-jobs/results`, TalentBrew's JSON results endpoint; Walgreens' robots.txt allows it, AT&T's does not): 100 ids per request, 100 pages per query (10,000), so a site over that is split by facet (country, then state, from the filter list of one 5 MB response; `FacetFilters[0].ID/FacetType/IsApplied`). The union is `complete` only when it reaches the site's own `data-total-results`, so a posting with no country or a mid-listing change makes it incomplete rather than closing anything. Walgreens measured live: 20,914 listed on 2026-12-24, complete, about 240 requests (22,363 at #281; count moves). Counts are per query (a posting in two states is deduplicated). AT&T (2,166 postings) answers headers over Node's 16 KB default, so it is `egress: local` and the runner script sets `--max-http-header-size`. Pay is empty in both JSON-LDs (stated in text only). Kroger is not Radancy (it is on Oracle Cloud). |
| recruitee | 3 | 2 | shipped, live-verified | no (list has description) | one GET `<key>.recruitee.com/api/offers/` per board; unknown board is 404, so an empty 200 is authoritative; pay from `salary` (string amounts, stated `period`); remote+hybrid both flagged leaves `workMode` unset; experience/education codes are categories, kept in `extras`; application form (`open_questions`) and other UI/translation/location-id fields are ignored (`IGNORED_FIELDS`). |
| rippling | 3 | 4 | shipped, live-verified | yes (description, pay bands, dates, locations) | Public board API `api.rippling.com/platform/api/ats/v1/board/<key>/jobs` (one JSON array, not paged: 739 rows / 431 distinct postings for Rippling; a posting open in several places repeats its uuid per place and is yielded once) + `/board/<key>/jobs/<uuid>` (404 is a `PostingGone`); robots.txt is 404; unknown board is 404 so empty is authoritative; locations come from detail `workLocations`; no `workMode` (the API states no dedicated structured field; place labels stay location text); `ats.rippling.com` answers a Cloudflare challenge and is not contacted. Probed 2026-12-24: `api.rippling.com` answered 63 requests (list + details, up to 3 concurrent and 100 ms spacing, ~21/s) with no 403/429, `Retry-After` or rate-limit header; the sweep and verify keep it at 2 in flight and a 250 ms start gap. |
| smartrecruiters | 1 | 4 | shipped, live-verified | yes (job ad) | unknown company answers 200 empty; `unpublishOn` maps to `expiresAt`; ETag is not honored (and listings are paginated). |
| starbucks | 4 | 6 | shipped, live-verified (21,240/21,240 complete, 2026-12-24) | yes (description, `position_details`) | Eightfold PCSX at `apply.starbucks.com`, shared `eightfold` factory; key `starbucks.com`. Listing (#392): the sitemap `/careers/sitemap.xml?domain=<key>` (every open posting with its `lastmod`) plus the newest search page (`/api/pcsx/search?start=0&sort_by=timestamp`: the reported count and postings too new for the sitemap), two requests; complete only when the distinct ids equal the count exactly and the page shares a posting with the sitemap (or holds the whole board), so a sitemap that still lists closed postings or lags by more than a page stays incomplete. A failed search page still lists the sitemap, incomplete; a failed sitemap fails the run. The fingerprint is `lastmod`; `position_details` is fetched for changed postings only. Each place's country code is the ISO code ending its `standardizedLocations` entry (`Sydney, NSW, AU`), paired entry for entry with `locations`. A first sync fetches ~21,200 details at 1 request/s (about 6 hours: it yields `progressed` and continues). Pay is stated as text only (`extras.payRange*`), kept as written; no employment type is stated. |
| successfactors | 1 | 4 | shipped, live-verified | yes (job page microdata: title, description, location, posted date, labelled fields) | SAP SuccessFactors Career Site Builder sites (`careers.jetblue.com`, `jobs.nexteraenergy.com`, `jobs.exxonmobil.com`, `jobs.deere.com`, `careers.sap.com`; key = site host from the reviewed list in the platform). robots.txt disallows only apply, talent-community and service paths. Listing is the site's `/sitemap.xml` (an urlset, or an RSS feed on ExxonMobil, Deere and SAP `/sitemap.xml`); the job page carries schema.org `JobPosting` microdata plus `data-careersite-propertyid` fields (department, facility, etc.). A 404/410 page is `PostingGone`; a page whose markup no longer matches fails the posting. SAP's listing feed has 317 job links while its `/search/` page lists 278; pages that state only `streetAddress` fall back to it (or the page's `location` field) for the place. Live-verified SAP full list: 317 complete, 0 issues/warnings; one request to the 5.2 MB feed. Not added: American Airlines (sitemap answers 403), and Wipro and Globant: their sites (`careers.wipro.com`, `career.globant.com`) follow the same sitemap and robots rules, but the job pages are a newer template that renders in the browser (`window.jobDataHidden = {}`, no microdata; Wipro's sitemap links redirect to `/job/<slug>/<id>-en_US/`), and the data call is not in the site's own scripts (checked 2026-12-31). |
| teamtailor | 3 | 3 | shipped, live-verified | no (RSS has the description) | one RSS feed per board, `<key>.teamtailor.com/jobs.rss` (also accepts `<key>.na.teamtailor.com`); 100 items per answer, paged by `offset`; unknown subdomain 404, empty 200 authoritative; map covers title/link/description, city+country places, `remoteStatus`, department, `pubDate`, extras `role`, `division`, `companyName`, `companyUuid` and `locationDetails` (street/postal); `guid` is ignored (it is the posting id). |
| tiktok | 3 | 2 | shipped, live-verified (full listing 3,541 complete) | no (description inline) | `POST api.lifeattiktok.com/api/v1/public/supplier/search/job/posts` with header `website-path: tiktok`, 200 per page (18 pages measured 2026-12-24), `count` must match the distinct ids; count changes, repeated ids and short pages report incomplete. The API host answers an empty robots.txt and lifeattiktok.com disallows only `/referral/`; the site footer links TikTok's terms of service, which forbid automated scraping without written approval; accepted by the owner. No posting date, work mode or pay (`job_post_info` is empty in every row). Apply is `/resume/<id>/apply`, the href of the job page's own Apply button. |
| walmart | 3 | 4 | shipped, live-verified | yes (job page `__NEXT_DATA__`) | careers.walmart.com (Walmart, Sam's Club, Global Tech; not on Workday). robots.txt disallows `/api` and `/results`, so the search API is NOT used: `sitemap.xml` (1 request, 15,323 posting ids measured, no dates) plus one ~30 KB page `/us/en/jobs/R-<id>` per new posting (first sync about 15,300 requests at one at a time, the sweep starting at a 700 ms gap and probing down to 250 ms; about 7% of sitemap ids answer 307 to job-not-found, whose Next page says `pagePath`/`query.page` is `job-not-found`: those are reported as `gone` postings by that structured marker, dropped from the listing instead of failing the run, so the board can still finish and they close by the normal absence rule). `recruitingStartDate`, `createdAt` and non-empty `shifts` go to extras; `profileMapping` stays in extras and is not turned into a department. The listing carries only ids, so a changed posting is not re-fetched until `version` is bumped. `egress: local`. |
| workable | 3 | 3 | shipped, live-verified | no (widget has the text) | one request per board (`apply.workable.com/api/v1/widget/accounts/<key>?details=true`), no paging, no pay fields; empty list is not authoritative (live accounts with nothing open answer 200 `[]`, unknown ones 404); heavy hosts answer 429 after ~60 quick probes, so keep it gentle; job-level `city`/`state`/`country` fill in when every `locations[]` entry is blank; `shortcode`, `shortlink` and `locations[].hidden` are ignored. |
| workday | 2 | 6 | shipped, live-verified | yes (description) | 2,000-result cap handled by facet splitting; unsplittable slices and premature short pages report incomplete; `jobPostingInfo.remoteType` labels map exact work modes (label kept in extras); see below. |

## Conditional listing (ETag)

A platform whose whole-board listing is one response may send the stored `ETag` as `If-None-Match` and
treat 304 as "unchanged since the last complete, fully applied run" (`Listing.notModified`). The run then
costs one request: no diff, no details, no uploads, and it never closes, ages or reopens a job. Probed live
(November 2026, one board each, 3 s apart, `GET`/`POST` the same call the collector makes):

| Platform | ETag sent | If-None-Match | Enabled | Why |
| --- | --- | --- | --- | --- |
| greenhouse | weak, stable | 304 | yes | stripe `?content=true`: 6.1 MB -> 0 B |
| ashby | weak, stable | 304 | yes | 1password: 2.3 MB -> 0 B (`max-age=60`) |
| lever | weak, stable | 200 (full) | no | palantir: the tag is sent but never honored; no `Last-Modified` |
| smartrecruiters | weak, stable | 200 (full) | no | AbbVie page 1: not honored; the listing is also paginated |
| oraclecloud | none | n/a | no | `no-store`; paginated |
| workday | none | n/a | no | `no-store`; POST, paginated, facet-split |

No probed host sent `Last-Modified`. The stored validator is versioned with the platform `version` and the
catalog `PREPARE_VERSION`, so a `map` change is never skipped. It is kept only after a complete listing with
every posting applied and no job on a first absence; any other run clears it.

## Workday

Workday requires a nonnegative integer `total` on every page. It keeps the highest reported total
if a board changes while paging, and marks the listing incomplete when the final count of postings
(unique ones plus rows without an `externalPath`) falls short. Facet coverage or duplicate pages
cannot establish completeness from page length alone; incomplete listings never apply job closure.

A slice that reports the cap is split by facet right after its first page; its other 99 pages would only repeat
what the children list. The parent is paged in full only when the children cover fewer than 2,000 rows. Measured
on Citi (wd5): 791 requests before, 692 after, the same 4,207 postings (identical id sets), complete. With no exact
partition, the split facet is the one whose counts cover the reported total with the smallest summed count (least
overlap), then the smallest largest leaf. Leaves are read largest first and a slice stops reading them once its
covered postings reach the reported total, so overlapping multi-valued facets do not re-read the tree.
`jobPostingInfo.remoteType` labels ("Remote", "Hybrid", "On-Site", "In Office") map through the shared exact
work-mode vocabulary; the stated label stays in extras.

Live behaviour (checked with curl and `tallo verify`, November 2026):
- `limit` is capped at 20: 21, 50, 100, 200 and 2000 all return HTTP 400. `offset` is honoured only up to 2000 on
  capped boards: from offset 2000 on they return the first page again and report `total` 2000 (Citi, Accenture,
  T-Mobile, ABB). PwC pages past 2000 with its real total (3,762). `total` is reported on every page on some
  boards and as 0 on later pages of others, so only the highest value is kept.
- A row with no `externalPath` (Accenture has one with only `bulletFields`) has no id and no detail URL. It cannot
  have a catalog row, so skipping it cannot close anything. It is reported once (`schema`, non-blocking) and
  counted toward `total`; it does not make the listing incomplete.
- HTTP 422 on the first request means the tenant is not served on that `params.wd` host (unknown tenant, or
  the wrong host: `zelis` is on `wd115`, not `wd1`). A valid tenant with a wrong site answers 404 `S21`
  ("Job_Posting_Site_ID"), which the engine already treats as a dead board. Hosts that are unknown to DNS
  answer nothing. `osv-amerisure/Amerisure` answers 422 on every Workday host we probed (wd1-wd30, wd100-wd120,
  wd501-wd503): the tenant is not discoverable from here; leave it until its site is known.
- HTTP 403 `S22` "permission denied" on the first request means the site exists but refuses the public listing
  (`wmeimg/160over90US`: the tenant's DRS outage page names the same site). The run fails with a readable
  message; closure never applies.
- A 422 or 403 on the first request is a failed run, not a dead board: the engine marks a board dead only on a
  first-request 404 or redirect. Making a 422 count as dead needs a change in `packages/collect`; the platform
  does not fake a 404.

## Field coverage, facts and ignored fields

Every platform exports `IGNORED_FIELDS` with a reason for each source field it does not map. `map` reads every
useful structured field into a typed contract field or into `extras`; facts stay as stated (no heuristics from
text) and typed-field promotion is held for after v1 (#378). `packages/platforms/test/field-coverage.test.ts`
fails when a fixture carries a field that is neither mapped nor listed in `IGNORED_FIELDS`; map snapshots fail
when a map output changes without a version bump. `tallo verify` reports unread fields and unread positional
slots. Structured extras are kept verbatim; pay text is never parsed, and unknown dates/places/work modes stay
unset.

All platforms map title, apply/job URL, description text, locations as the source names them (country/region/city
only when the source states those fields), work mode from exact vocabularies, department, employment type, posted
and updated dates, requisition id when stated, pay only when structured (in the source's own interval) and source
extras. Full per-field lists live in each platform's `IGNORED_FIELDS` and mapper.

Personio (`https://<key>.jobs.personio.de/xml`, the `.de` host serves `.com` boards too): the feed is XML, parsed
with fast-xml-parser, and answers in the board's default language. A position with no description in that language
has an empty `jobDescriptions`; `detail` then reads `?language=en` (once per run and board) and takes the
description from there. An unknown board answers 404; a 200 with no positions may be a board whose feed is off, so
empty is not authoritative. `salaryInformation.type` maps yearly/monthly/weekly/daily/hourly, anything else is
`unknown`; `yearsOfExperience` bands map to experience. Seniority, schedule, occupation and keywords go to extras.
`listing.id` and `listing.jobDescriptionCombined` are ignored. Boards whose postings have no description in any
language (e.g. hyntelo) are not seeded. No fingerprint: the feed has no volatile fields.

Oracle Cloud (`params.siteNumber`): hosts are `*.fa.oraclecloud.com`, `*.fa.us2.oraclecloud.com` and
`*.fa.ocs.oraclecloud.com`, plus the one custom host `enterpriseplatform.dell.com` (Dell; `jobs.dell.com` sends
candidates there; list `CX_1001`, site `careers`, 589 requisitions measured). An unknown siteNumber silently
returns the host's default board, so `list()` probes a site that cannot exist and refuses a site whose total and
first requisition Id both match the probe, unless the source says `params.defaultSite: true`. (Edmn CX_1 and
hcwp CX_1 share only their newest posting with the host default and are distinct boards, so both signals must
match.) The seeds that carry `defaultSite: true` are the host default. Tenet (`eodr`, CX_1001) is a distinct board
(different total, 94 of the first 100 Ids shared with the host default) and is not seeded yet. Listing stops at
10,000 results and reports incomplete.

The finder is read 200 rows a page (it clamps a larger `limit` to 200; checked live with 500), newest first
(`sortBy=POSTING_DATES_DESC`, so offsets stay stable while postings arrive) and without facet arrays
(`facetsList=NONE`; nothing reads them). Two boards (eeho, edel) still end with a short final page: the finder's
`TotalJobsCount` counts rows it never serves. Measured live on 2026-12-24: eeho reported 3,319 and served 3,317
distinct ids (16 full pages plus 117); edel reported 1,123 and served 1,122 (six pages ending at 122). The same
shortfall appears with limit 100 or 200, newest-first / oldest-first / relevancy order, `expand=all`, and with or
without `facetsList=NONE`; edel's workplace-type facet also sums to 1,122. No query shape reaches the missing
rows, so it is an upstream count inconsistency (`TotalJobsCount` includes unpublished or otherwise unlisted
requisitions), not our paging. Those boards stay `complete: false` and never close postings.

Large Oracle boards are partitioned into separate source configs instead of one source that hits the finder's
10,000 cap. A partition key is `<host>/<label>` (the host stays the Oracle site; the label keeps the source id
unique); its params narrow the finder with any of `postingStartDate` and `postingEndDate` (inclusive
`YYYY-MM-DD`), `selectedLocationsFacet`, `selectedCategoriesFacet` and `selectedOrganizationsFacet`
(semicolon-separated numeric facet ids, as the finder's facet arrays expose them). `validate` rejects malformed labels, dates and facet lists. A partitioned
source whose first page reports more than 10,000 results records a pagination issue and returns `complete: false`
immediately, so a mis-sized partition can never close jobs. Partitions should be disjoint (date windows, or
location/category facet groups that sum to the date's total); a posting listed by both an old unpartitioned
source and a partition shares company, title and description, so it gets the same `dedupe_key` and folds into
one duplicate group until the old source is retired (retirement removes its rows and hands the surviving row the
canonical).

Dollar General (`ibxwjb.fa.ocs.oraclecloud.com`, CX_1, 91,477 postings on 2026-12-24) is split into 16 sources:
9 posting-date windows (largest 7,361), the 2016-08-26 burst of 38,041 split into five location-facet state
groups whose counts sum exactly to 38,041, and the 2026-09-20 burst of 10,204 split by category (Key Carrier
7,741; the other three categories 2,463). The windows sum to the site's 91,477. The open-ended source starts
2026-12-25 and has about 6 months of headroom before new postings push it past 10,000; split it again before
then (the guard reports it incomplete, never closes).

Marriott (`ejwl.fa.us2.oraclecloud.com`, CX, 11,565 postings on 2026-12-25) is split into two organization-facet
groups, 8 organizations (largest Marriott Hotels, total 8,025) and the other 28 (total 3,540), whose counts sum
to 11,565. Its posting-date windows do not work: the pre-2026-12-01 window reports 4,505 but serves 4,431 ids
(74 older rows the finder counts but never lists, 1.64%), over the 1% shortfall accepted on short boards; the
organization groups keep that shortfall at 44/8,025 (0.55%) and 30/3,540 (0.85%) as newer postings dilute it.
AutoZone (`egud.fa.us2.oraclecloud.com`, CX_1, 9,843 on 2026-12-25, measured 10,014 earlier) is split into three
posting-date windows: 1970-01-01 to 2026-11-30 (2,839), 2026-12-01 to 2026-12-24 (6,999) and since 2026-12-25
(5), summing to 9,843. It posts about 300 postings a day, so its open-ended source has roughly a month of
headroom before the guard reports it incomplete; split it again before then.

Many Oracle tenants count a few requisitions the finder never lists: one page comes back short, at the
same offset on every try. When the newest-first pass holds fewer rows than `TotalJobsCount`, the
collector reads the board once more oldest first at 199 rows a page, so page edges rarely fall on the
same rows. A row lost at a page edge shows up in that pass; a counted but unlisted row is missing again.
The listing is complete when the passes together hold every counted posting under one unchanged count
(the 199-row pass also covers rows Oracle duplicates in its answer), or when both passes list the same set
at most 1% below it; anything else reports incomplete. The 1% is the accepted risk: a listed row that both
passes miss would be taken for an unlisted one. Measured 2026-12-25 on ejis, ebxr, edel, hcml, elfw, eofe
and fa-etvc: both orders agree, 1 to 5 rows (0.06% to 0.64%) below the count. Lifepoint
(`ibnjjb.fa.ocs.oraclecloud.com`, CX_1, 3,851 postings) serves two postings twice in every query shape
(362396 and 362684); the newest-first 200-row pass spends two slots on the repeats and lists 3,849, while
the 199-row pass lists all 3,851, so the union covers the count and is complete.

Teamtailor (`key` = the `<key>.teamtailor.com` or verified North American `<key>.na.teamtailor.com` subdomain):
`GET /jobs.rss` returns every open job with its description in one request, so there is no detail call and no
fingerprint (no field in the feed is volatile). One answer holds at most 100 items (a 112-job board answers 100;
`?offset=100` returns the other 12), so a full answer is followed by the next `offset`; a short answer is the end.
A full answer that adds nothing new reports `complete: false`. An unknown subdomain answers 404 (a dead board); a
real board with no jobs answers 200 with an empty channel, which is authoritative. Boards on a custom domain
(`gofore.teamtailor.com` answers 301 to its own site) are not reachable through the allowlist and are not
seeded. Mapped: title, link, description, locations (`tt:city` + `tt:country`, or `tt:name` when both are
missing), `remoteStatus` (`fully` is remote, `hybrid`, `onsite`; `none` is unknown), `tt:department`, `pubDate`,
extras `role`, `division`, `companyName`, `companyUuid`, and `locationDetails` (street/postal when stated). The
feed carries no pay, apply URL, employment type or experience. `guid` is ignored because it is the posting id.

## Calls and conversions kept small

- Greenhouse: `?content=true&pay_transparency=true` on the board listing already returns `pay_input_ranges` for
  every posting; the per-posting detail call is gone. The application `questions`, `compliance` and
  `demographic_questions` are not kept.
- SmartRecruiters: `unpublishOn` (the scheduled unpublish date) is the posting's `expiresAt`.
- Rippling: `ats.rippling.com` answers a Cloudflare challenge, so the platform reads only the public
  `api.rippling.com` board API (one list request, one detail per posting).
- Uber: the careers search RPC (`/api/loadSearchJobsResults`) sits under `uber.com/api/`, which robots.txt
  disallows (`disallow: */api/`), and the careers pages answer 406 to a plain client. Not read.
- Darwinbox (`<tenant>.darwinbox.in`: Rapido, Unacademy, upGrad, Darwinbox): every request answers 403 behind
  Cloudflare bot management (`__cf_bm`), so it needs a browser session. Not read (checked 2026-12-31).
- TurboHire (`<tenant>.turbohire.co`: Flipkart, Ola): robots.txt disallows every crawler except Googlebot's jobs
  sitemap. Not read (checked 2026-12-31).

## Not done on purpose

SmartRecruiters `false`/`false` as onsite (ambiguous with "Flexible"); BambooHR `locationType` codes
(unverified); pay parsed from prose; country or city derived from text-only sources; properties or fields whose
meaning is not pinned by fixtures (Google positional slots, Meta internal fields, Phenom's embedded requisition
record).
