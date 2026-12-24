# Retailers and large employers: findings (2026-11-21)

Already covered by existing boards: Home Depot, Lowe's, Costco (iCIMS), Verizon, T-Mobile, Nike, Target, CVS (Workday), McDonald's (SmartRecruiters corporate board).
Added: Disney (Workday `disney/disneycareer`, wd5).

## Radancy TalentBrew (AT&T, Walgreens): built as `radancy`

- `www.att.jobs`: robots.txt disallows `/search-jobs/`, so listing is `sitemap.xml` (2,166 `/job/` URLs) and detail is the job page JSON-LD.
- `jobs.walgreens.com`: `/sitemap.xml` redirects to `/en/sitemap.xml`, which holds exactly 500 `/en/job/` URLs (capped), so the listing is `complete: false` there.
- Kroger is not on TalentBrew: `jobs.kroger.com` redirects to `krogerfamilycareers.com`, an Oracle Cloud HCM site (`eluq.fa.us2.oraclecloud.com`, `CX_2001`), already seeded in `sources/oraclecloud.json`.

## Listing surfaces for the issue #186 list (checked 2026-11-22; robots.txt respected, no 403 or bot wall bypassed)

Done:
- Kroger: `jobs.kroger.com` redirects to `krogerfamilycareers.com`, an Oracle Cloud HCM site (`eluq.fa.us2.oraclecloud.com`, `CX_2001`); already seeded in `sources/oraclecloud.json`.
- Dell: `jobs.dell.com` is an Oracle Cloud HCM front end whose candidate site lives on `enterpriseplatform.dell.com` (`CX_1001`, site path `careers`, 589 requisitions). Seeded as `oraclecloud:enterpriseplatform.dell.com`; that host is the one custom host `oraclecloud` accepts. The HCM API answers; the earlier 403 was from `jobs.dell.com` itself, which now answers 200 for browsers.

Feasible, not built (each needs its own platform or a generalised one):
- Starbucks: built as `starbucks`. `microsoft` and `starbucks` are two sites of one Eightfold PCSX implementation (`packages/platforms/src/eightfold`), kept as separate platform ids so the shipped Microsoft source id and data do not move. `apply.starbucks.com`, domain `starbucks.com`, about 21,500 postings; dry run clean (`tallo verify starbucks:starbucks.com -n 5`).
- FedEx: built as `fedex` (see `docs/platforms.md`): the two `-en` sitemaps (tenants `a0a4453b` US/Canada and `c84076ce` international) as a fixed set, job page JSON-LD for the detail. Other locale sitemaps repeat the same postings.
- Publix (rechecked 2026-11-22): `jobs.publix.com` robots allows everything, but its only sitemap lists role pages (no `JobPosting` JSON-LD, no requisitions) and every role page links to the BrassRing site (`sjobs.brassring.com`, partner 26173, site 5197). BrassRing is a client-rendered search with no sitemap and no static listing; its search is an AJAX call that needs a session cookie and anti-forgery token, which `Http` cannot carry and which is the portal's own session protection, so it is not built. Not feasible with a clean public surface.
- Best Buy: retired. `jobs.bestbuy.com` and `careers.bestbuy.com` redirect to BrassRing (`sjobs.brassring.com`, partner 25632, site 5649), an unsupported client-rendered ATS, and the former ServiceNow sitemap `bestbuy.service-now.com/api/93622/seo/sitemap` answers 403 (2026-12-24). No supported listing surface remains.
- UPS: built as `phenom` (key `www.jobs-ups.com`). robots.txt disallows only apply, cart, chatbot and `*/px-widgets` paths, so `POST /widgets` (`ddoKey: "refineSearch"`, the call `/us/en/search-results` makes itself) and the job pages are allowed. The widget returns the US English board in pages of 100 (`totalHits` 4,255 on 2026-11-22; nothing past offset 10,000). The job page embeds the whole requisition record in `phApp.ddo.jobDetail`, which includes internal HR fields that name people (employee being replaced, justification, supervisory org); the collector never keeps it and reads only the public `JobPosting` JSON-LD for the description. A job that is closed answers 410. Dry run clean (`tallo verify phenom:www.jobs-ups.com -n 5`).

Blocked or unresolved:
- Lockheed Martin (rechecked 2026-11-22): `www.lockheedmartinjobs.com` still answers 302 to `/cgi-bin/ext_redir.pl` and then a generic 404 for every path, including robots.txt; `www.lockheedmartin.com` robots.txt lists only marketing sitemaps and its careers page links to that same dead host. No public listing surface exists.
- Albertsons (rechecked 2026-11-22): `careers.albertsonscompanies.com` does not connect (no DNS answer for robots.txt) and `albertsonscompanies.com/robots.txt` answers 403 (bot wall). Not bypassed; no public listing surface reachable.
- Tesla, McDonald's careers site: 403 on robots.txt and pages (bot wall); skipped.
