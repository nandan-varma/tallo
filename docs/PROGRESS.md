# Status

Collection runs on the Mac (`tallo sync` by hand, or `tallo sweep` from the runner or menu-bar app), which collects
everything. The [AWS pipeline](../infra/aws/README.md) is a supported canary that runs a small daily sample (EventBridge
08:00 UTC dispatch, ~13 runs/day measured in D1 as runner `aws-lambda`), sized within AWS free usage so we know it keeps
working; it is not the primary path and may become it later. The Cloudflare cloud collector is supported and tested
but switched off (`COLLECT_ENABLED=0`; no five-minute trigger while off). Postings hide after 14 days without a fresh
listing. Design reasons: `docs/decisions.md`; operating: `docs/runbook.md`; platforms: `docs/platforms.md`.
Collector parity check: `pnpm parity` (verified on `lever:15five`).

## Catalog (2026-12-24 `tallo sources`)

10,962 boards on 32 platforms (`pnpm --filter @tallo/runner tallo sources`). The last full catalog recount
(2026-11-22) had 9,528 boards on 26 platforms, 727,726 open postings and 9,303 employers.

## Next

Work and decisions live in GitHub issues; this is only the map.

- **Credits-gated (hold until the monthly Cloudflare credits renew):** #265 D1 backup
  schedule, #270 the overdue sweep and first syncs of the new collectors (Starbucks,
  FedEx, Radancy incl. Walgreens' full listing, Dell, UPS `phenom`, Best Buy). #264 cloud collector stays supported
  and off until wanted.
- **#137 Apple:** a collection trial was started 2026-11-22; read its result there, then decide.
- **#269** TypeScript 7 / cf held back.
- **Spend caps:** \$1 hard caps on the Workers and Durable Objects families (Cloudflare dashboard). Hitting one blocks
  usage, including the public site, until the next billing period.
- **Releases:** `apps/api/package.json` pins `cf` 1.4.0 and `wrangler` 4.176.0.
  `pnpm test` includes a local-D1 check of the run-start path (`apps/api/test/d1.test.ts`); the unit tests alone cannot
  catch D1-only failures.

## Known limits (accepted)

- Search lists at most 300 results per query (`SEARCH_RESULT_CAP`); refine the query rather than page deeper.
- `countryCode`, `postedAt`, pay and work mode are null where the source states nothing; they are never inferred.
- Two Oracle boards (eeho, edel) end partial with "Short page": the finder's `TotalJobsCount` is 2 / 1 higher than
  the rows any query returns (measured 2026-12-24: eeho 3,319 vs 3,317; edel 1,123 vs 1,122). Partial runs never
  close postings. Dollar General is split into 16 date/location/category sources, each under 10,000
  (docs/platforms.md); a partition over the cap reports incomplete.
- Uber's careers API path is disallowed by its robots.txt, HirePro needs a captcha, and Eightfold tenants answer 403:
  none of them is scraped. Rippling's web host `ats.rippling.com` answers a Cloudflare challenge (403) to the runner;
  the collector uses the public `api.rippling.com/platform/api/ats/v1` board JSON (robots.txt 404, no challenge),
  which returns the whole listing in one response.
- A first Walmart sync is about 15,300 requests, and about 7% of its sitemap ids are expired: those answer a
  job-not-found page and are dropped from the listing as `gone` (they close by absence), so the board can finish.
  Microsoft is about 2,600 requests.
- About 42 Gem, Pinpoint and Breezy boards were added without a `tallo verify` run; a failing one shows as a
  partial or dead board. Rippling's 236 configured boards were screened against the public list endpoint on
  2026-12-24 (231 live, 4 empty, 1 unknown board 404) and 8 diverse boards were live-verified clean.
