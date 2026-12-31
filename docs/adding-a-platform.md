# Adding a platform

A platform is one folder under `packages/platforms/src/<id>/` (an `index.ts`; shared helpers live in `src/kit.ts`)
plus an import and an entry in `src/index.ts`.
Nothing else changes: not contracts, not the db, not the runner.

## Steps

1. Explore the public API with curl. Note: list endpoint, pagination, detail endpoint, where description,
   locations, pay, department, dates and apply URL live, and what an unknown board returns.
2. Record fixtures into `packages/platforms/test/fixtures/<id>-list.json` (and `-detail.json`): 2 real rows,
   trimmed of huge unrelated blobs, never secrets.
3. Write `index.ts` exporting a `Platform`:
   - `hosts`: every hostname the platform may contact (allowlist; `*.suffix` allowed).
   - `validate(source)`: reject malformed `key`/`params`.
   - `list`: yield `{id, listing}` per posting untouched. Return `{complete, emptyIsAuthoritative}`.
     `complete` is true only when you saw the real end of the whole listing. If the response shape is
     unexpected, `throw new SchemaError(...)` (from `kit.ts`) (never return an empty list).
     `emptyIsAuthoritative` is true only if an empty answer proves the board has no jobs (an unknown
     board that also answers 200 `[]` means false).
   - `detail` (optional): per-posting extra payload. Only called for changed postings. A posting the source no
     longer has (a job page that says "not found", an expired id still listed by a sitemap) throws
     `PostingGone`: the engine drops it from the listing and the posting closes by the absence rule, instead of
     failing the board's details for every run.
   - `fingerprint` (optional): drop volatile fields (relative dates, counters) so an unchanged posting is not
     re-fetched or re-written.
   - `version`: start at 1 and bump it on every change to `map`; the next sync re-maps every posting of the
     platform (details from the runner's cache) and writes only rows whose content changed.
   - `map`: pure. Read fields explicitly through `lookup(detail, listing)` (no spreads). Put typed facts in the
     typed fields; put source-specific leftovers worth searching later in `extras`; everything else
     stays in the raw payload. Use `describe(html...)` for description text and `locations([...])`.
     Map pay to `Money[]` with currency/interval/component, and experience to `Quantity[]`, only from
     structured source fields. Use the interval the source states and leave it `unknown` otherwise. Work mode
     comes from a closed vocabulary of exact labels for that source field (`workModeOf(value, vocabulary)`);
     keep the raw value in `extras`. Never fabricate a requisition id from the posting id. Nothing
     is parsed from description text: the database stores what the source stated and the reader judges the rest.
4. Register it in `src/index.ts`.
5. Tests in `packages/platforms/test/` (a `<id>.test.ts`, or `platforms.test.ts` / `generic-ats.test.ts` for
   simple ATS boards; fake `Http` and fixture loaders are in `test/helpers.ts`): list, pagination/completeness,
   map assertions on fixtures, and the failure modes (malformed response, empty list).
6. Add sources: `sources/<id>.json` (`[{key, company, params?}]`). The file name is the platform id.
7. Verify live: `pnpm --filter @tallo/runner tallo verify <id>:<key> -n 5`. Check `warnings`, `presence`
   and `unmapped`; anything valuable in `unmapped` should be mapped or consciously left in raw.
   To find boards for an existing platform from a list of careers URLs, use
   `pnpm --filter @tallo/runner tallo discover urls.txt` (see `docs/adding-sources.md`).
8. Update `docs/platforms.md`, then `pnpm check`, then open a PR.

## Hard cases

- Result caps (Workday's 2,000): partition the query (facets, date ranges, locations) and dedupe; if a
  slice cannot be partitioned return `complete: false`.
- Sites needing a browser session: out of scope for the runner today; record in `docs/platforms.md` as blocked.
- Rate limits: prefer per-host settings in the runner over platform-specific sleeps.

## Discovery lessons (from the retired EveryRole scraper)

- Most "impossible" careers sites are a known ATS or a plain JSON call. Before a browser: `curl -sIL` the careers
  URL for ATS markers (a `grnh.se` link, an `icims.com` apply page), then grep the site's own JS bundles for
  `api`, `algolia`, `search`, `endpoint`; the real listing call is usually a plain string there.
- Algolia careers boards: the app id, search-only key and index name sit in the bundle (public by design). The
  listing is one `POST https://<appId>-dsn.algolia.net/1/indexes/<index>/query` with `X-Algolia-Application-Id` and
  `X-Algolia-API-Key` headers and body `{"query":"","hitsPerPage":1000,"page":<n>}`, paged until `nbPages`. Read the
  key from the bundle each time; do not commit one.
- Search APIs often default to relevance, so stale postings outrank fresh ones. Set an explicit newest-first
  parameter when one exists, and never rely on order for completeness: compare the collected count with the
  source's own total.
- A site whose feed repeats the same ATS under another brand (VMware under Broadcom, Splunk under Cisco) is one
  source, not two; a second source duplicates every posting.
- A board that moved ATS (Mishimoto: Greenhouse 404, now Rippling) is a new key on the new platform.
- A WAF that bans on bursts (Akamai on Infosys and Uber, AWS challenge on Eightfold, Avature stretching responses)
  is handled by per-host limits and short read timeouts; a listing must survive failed details.
- Many "listing rows" are not postings (campaign or talent-community pages with no apply URL): skip rows with no
  link instead of inventing one.

Per-site endpoint notes for sites Tallo does not collect yet: `docs/candidates-from-everyrole.md`.
