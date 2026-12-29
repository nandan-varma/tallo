# Candidate platforms from EveryRole

EveryRole (a retired Python scraper) had working fetchers for sites Tallo does not collect. This is what they
learned, so nothing needs re-investigating. Nothing here is implemented. Endpoints were verified by EveryRole
between 2026-09-23 and 2026-10-15, not by Tallo; re-check with curl before building (`docs/adding-a-platform.md`).
Counts are the open postings EveryRole stored when it was retired (2026-11-28) unless noted. robots.txt was not
re-read for any host here: read it first, and drop a site whose rules disallow the path (configured hosts only, as with Uber).

Tracking issue: nandan-varma/tallo "Candidate collectors from EveryRole" (checklist by size).

## Already covered (no work)

- Roblox: `greenhouse:roblox`. EveryRole read a CloudFront feed, redundant.
- Anduril: `greenhouse:andurilindustries`. EveryRole read the site's Algolia index (about 2,000 rows), redundant.
- Hugging Face: `workable:huggingface`.
- Goldman Sachs (`higher`): `goldman`.
- Netflix, Starbucks, Microsoft: shipped Eightfold adapters.
- Meta, IBM, Apple, Google, Amazon: shipped.

## Candidates, largest first

### Capgemini (6,609) - best value
- `GET https://cg-jobstream-api.azurewebsites.net/api/job-search?size=500&page=<n>` (1-based; 1,000 works). No auth.
  Answer `{data: [...], total}`; every row carries description HTML, `apply_job_url`, `location`, `contract_type`,
  `professional_communities` (department), `updated_at`. Stop on an empty or short page: about 14 requests.
- Quirks: ids are `<ref>-<locale>_<source>` (use verbatim); no posted date (`indexed_at` is an ingest stamp, not a
  fact); no work mode or pay; contract labels are localized; the index is Capgemini's SuccessFactors export. No sort
  parameter, so paging is the only coverage guarantee: compare against `total`.

### Wipro (4,793)
- `POST https://careers.wipro.com/services/recruiting/v1/jobs`, JSON body `{keywords:"", locale:"en_US",
  location:"", pageNumber:<n from 0>, sortBy:"recent", pageSize:10}` (the server caps pageSize at 10). Answer
  `{jobSearchResult: [{response: {...}}], totalJobs}`. About 600 pages.
- Quirks: no public detail endpoint (OData 401, other paths 404/405), so no description. `docs/platforms.md` already
  records that Wipro job pages answer 403 (successfactors). Sustained paging gets 503 for longer than a short
  backoff; EveryRole paced 400 ms and retried with 30 s pauses, and never accepted a partial listing (a partial run never closes: that
  is `complete: false`). `unifiedStandardStart` is an expected start date, not a posted date. Link:
  `https://careers.wipro.com/search/JobDetails?job=<id>&locale=en_US`.

### TikTok (about 4,265, measured 2026-10-15)
- `POST https://api.lifeattiktok.com/api/v1/public/supplier/search/job/posts`, headers `website-path: tiktok`,
  `content-type: application/json`, body `{recruitment_id_list:[], job_category_id_list:[], subject_id_list:[],
  location_code_list:[], keyword:"", limit:200, offset:<n>}`. Answer `{code:0, data:{job_post_list, count}}`; page
  until `offset >= count` (about 22 requests). Check `code === 0`.
- Fields: `id`, `code` (requisition), `title`, `job_category.en_name`, `city_info` (walk `parent` for city, state,
  country), `recruit_type.en_name`, `description` + `requirement` (HTML). No date, no work mode, no pay. Page URL
  `https://lifeattiktok.com/search/<id>`.

### Eightfold tenants (EveryRole's five total 4,409 including Netflix and Starbucks, which Tallo has)
- New tenants: Qualcomm (`careers.qualcomm.com`, domain `qualcomm.com`), Morgan Stanley (`morganstanley.eightfold.ai`,
  `morganstanley.com`, 1,304 postings), Ericsson (`jobs.ericsson.com`, `ericsson.com`).
- EveryRole used PCSX: `GET <origin>/api/pcsx/search?domain=<d>&query=&location=&start=<n>` (10 a page, newest first)
  and `GET <origin>/api/pcsx/position_details?position_id=<id>&domain=<d>`. GET only: the edge rejects POST. Its
  `postedTs`/`creationTs` are index stamps, not posting dates. Its detail calls tripped an AWS challenge when dense
  and parallel (paced 300 ms, two at a time).
- Conflict to settle first: `docs/platforms.md` (breezy row) records tenants answering 403 "Not authorized for PCSX".
  Tallo's `eightfold` factory pages `/api/pcsx/search` 10 rows a request, so a tenant that serves that JSON API is a
  config addition to the factory in `packages/platforms/src/eightfold/index.ts`, not a new adapter. Probe each
  tenant with one request before deciding.

### Siemens (2,003) and TSMC (784): Avature portals
- Siemens: `GET https://jobs.siemens.com/en_US/externaljobs/SearchJobs?listFilterMode=1&folderRecordsPerPage=6&
  folderOffset=<n>` (6 a page, fixed; newest first), detail `GET .../externaljobs/JobDetail/<id>`. About 340 list
  pages and 2,000 detail pages.
- TSMC: `GET https://careers.tsmc.com/en_US/careers/SearchJobs/?jobRecordsPerPage=10&jobOffset=<n>` (10 a page),
  detail `.../careers/JobDetail?jobId=<id>&source=External+Career+Site`. The host answers 403 to a plain client (a
  Cloudflare TLS-fingerprint gate); EveryRole passed it only with `curl_cffi` Chrome impersonation. Tallo's `Http`
  cannot impersonate, so this is blocked like the sites in `docs/PROGRESS.md` until that changes.
- Both are server-rendered HTML, same markup family (`article--result`, `article__content__view__field__label`).
  Siemens detail has Posted since (`DD-MMM-YYYY`), Job type, Work mode ("Office/Site only", "Remote", "Hybrid";
  anything else is unknown), Location(s); no pay or department. TSMC list rows carry location, employment type and
  `Posted: MMM DD, YYYY`; the description is the "Job Responsibilities" field. Avature throttles long crawls by
  stretching responses: use a read timeout (15 s) and treat a timeout as a failed detail, not a gone posting. One
  Avature adapter with per-site selectors could serve both.

### Wells Fargo (1,532)
- `GET https://www.wellsfargojobs.com/en/jobs/?page=<n>` (1-based, 20 links `/en/jobs/r-<id>/<slug>/` a page; stop
  on a page with no links, 100+ pages), detail is the job page `JobPosting` JSON-LD (identifier `R-<id>`,
  `datePosted`, `employmentType`, `jobLocation[].address`, description). No work mode or pay. Cloudflare-fronted but
  answered plain HTTP.

### Infosys (1,242)
- Portal `digitalcareers.infosys.com` (all countries; India and China are on `career.infosys.com/joblist`). The
  listing is an Algolia query: `POST https://UM59DWRPA1-dsn.algolia.net/1/indexes/production_Infosys_jobs/query`
  with the search-only application id and key headers (both are published in the site's own JS bundle; re-read them
  there rather than copying them here), body `{query:"", hitsPerPage:1000, page:<n>}`, until `nbPages`.
- Rows without `redirect_url` (about 1.3%) are campaign pages ("Job Fair", "Awareness - IT"), not postings: skip.
  Fields are arrays (`title`, `reqid`, `domain`, `country`, `work_location`): take the first. Detail pages are HTML
  (`.description-page-right`, hidden input `apply_url`) behind an Akamai WAF that banned the probing IP when bursted;
  EveryRole paced 400 ms, two at a time. `www.infosys.com` itself is Akamai-walled.

### SAP (745)
- `careers.sap.com` is the live board (`jobs.sap.com` is a stub). `GET https://careers.sap.com/search/?q=&startrow=<n>`
  (25 rows, fixed; total in the results `aria-label` "Results 1 to 25 of N"; never pass `sortColumn`, it empties the
  page). Detail `GET /job/<slug>/<reqId>/`: `.jobdescription`, meta `datePosted` (Java date "EEE MMM dd HH:mm:ss zzz
  yyyy"), apply link `/talentcommunity/apply/<reqId>/`, and "Requisition ID" / "Employment Type" lines inside the
  description. Work mode appears only in titles or prose: leave unknown.

### Atlassian (337)
- One request: `GET https://www.atlassian.com/endpoint/careers/listings`, no auth, no paging, about 290 to 340 rows
  with full description parts (`overview`, `responsibilities`, `qualifications`), `category`, `locations[]`, `type`,
  `payRanges` (prose per zone), `portalJobPost.portalUrl` (the iCIMS apply page) and `portalJobPost.updatedDate`. The
  site page is `https://www.atlassian.com/company/careers/details/<id>`. No posted date. The ATS underneath is iCIMS,
  but the listing endpoint is simpler than the portal.

### Shopify (117)
- No public API. `GET https://www.shopify.com/careers` is a React Router app whose jobs are inside
  `streamController.enqueue("...")` chunks: a flattened array in which reference maps (`{"_<n>": <pos>}`) name keys by
  array position (negative position is null). The list is under key `($locale)/careers` -> `jobPostingsWithJobs`;
  detail `GET /careers?ashby_jid=<id>` (302 to the canonical page) carries `descriptionHtml`. Fields: `teamName`,
  `locationName`, `workplaceType` (Remote, Onsite, Hybrid), `publishedDate`, `updatedAt`. It is Ashby data, but
  `jobs.ashbyhq.com/shopify` is not public (404, checked 2026-11-28). Fragile: breaks when the front end changes. Low
  value for 117 rows.

### Cisco and Splunk (1,332 in sitemaps)
- `careers.cisco.com` is Phenom TXM; the search API answers `Tenant not identified` to anonymous calls. The
  sitemap (`/global/en/sitemap_index.xml`, three sub-sitemaps, 1,332 job URLs, about 117 with "splunk" in the slug)
  works. Tallo's `phenom` platform lists through `POST /widgets`, so try a Cisco board there before anything else.
  Splunk roles are Cisco requisitions: never add a second source for them (it duplicates every posting).

## Not collectable

- Uber (614): the listing API `GET https://jobs.uber.com/api/jobs/search?page=<n>` (10 a page, 55 pages, no auth,
  full HTML descriptions, `Remote` flag, `Salary.Description` prose) is disallowed by Uber's robots.txt
  (`disallow: */api/`), and the careers pages answer 406. Do not read it (already in `docs/platforms.md`).
- Tesla: the careers API (`/cua-api/apps/careers/state`, `/cua-api/careers/job/<id>`) is behind Akamai Bot Manager's
  JavaScript sensor; a plain client gets 403. robots.txt unreadable at the time. Needs a managed browser.
- Meta: shipped (see platforms.md); its robots notice asks for written permission.
- VMware: no board exists (acquired by Broadcom; legacy hosts dead, the Workday tenant answers 422). Broadcom is
  already `workday` and has no VMware-branded roles.
- HiringCafe: an aggregator of other employers' postings (HTML search pages plus JSON-LD detail), not an employer.
  Tallo links to the employer's own application, so it is not a source. Skipped on purpose.

## Boards EveryRole had that Tallo removed

EveryRole's registry still held about 340 boards (174 Greenhouse, 113 Ashby, 53 Lever) that Tallo removed after live
404s (commits `2d22ed1`, `28ed4fc`, `b9b826a`). Re-checked on 2026-11-28 with one request each for Greenhouse
`deepmind`, Ashby `mistral` and Lever `aircall`: all still 404. Do not re-import from that registry. Its only
genuinely new boards are in `sources/` already (see the commit that added them); EveryRole's iCIMS entries (AMD,
Rivian) are custom career-site APIs, not iCIMS portals, so they do not fit `icims` keys.
