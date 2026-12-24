# Adding sources (companies / boards)

Sources are trusted configuration: `sources/<platform>.json`, an array of
`{ "key": "...", "company": "...", "params": { ... } }`. The platform comes from the file name; the source id
is `<platform>:<key>`.

| Platform        | key                                              | params                                                                        |
| --------------- | ------------------------------------------------ | ----------------------------------------------------------------------------- |
| greenhouse      | board token (`boards.greenhouse.io/<key>`)       | `region: "eu"` for the EU host                                                |
| lever           | company slug (`jobs.lever.co/<key>`)             | `region: "eu"`                                                                |
| ashby           | board name (`jobs.ashbyhq.com/<key>`)            | none                                                                          |
| smartrecruiters | company identifier                               | none                                                                          |
| workday         | `tenant/site`                                    | `wd` (e.g. `wd5`), from `https://<tenant>.<wd>.myworkdayjobs.com/<site>`      |
| radancy         | site host (`www.att.jobs`, `jobs.walgreens.com`) | `sitemapPath` when not `/sitemap.xml`; `searchPath` for a full search listing |
| google          | `careers` (one board per company site)           | none                                                                          |
| apple           | `careers` (one board per company site)           | none                                                                          |

## Discovery from a list of URLs

```
pnpm --filter @tallo/runner tallo discover urls.txt          # report only
pnpm --filter @tallo/runner tallo discover urls.txt --write  # add the clean boards to sources/<platform>.json
```

`urls.txt` holds one careers or job URL per line followed by a tab and the company's display name (`https://jobs.gem.com/acme/jobs/1<TAB>Acme Corp`; `-` reads stdin); a board without an explicit company is rejected before any request, and no company name is derived from the slug. Public places that list real apply links:
internship and new-grad trackers on GitHub (`gh search code <host>`), vendor customer pages, search results
for `site:<ats host>`. The command maps each URL to `platform:key` (shapes in `apps/runner/src/discover.ts`),
skips configured boards and duplicates, dry-runs each new board with the same check as `tallo verify`, and
accepts a board only if it lists postings with no issues or warnings. It prints accepted ids, rejects with the
reason, URLs it did not recognise and the count already configured. A board whose host is not covered by a shape
is added by hand (see below). The company name is the reviewed name people use, supplied explicitly after the tab;
it is never generated from the board key. Boards verify four at a time (`-c, --concurrency <n>`); one shared host limiter keeps each
platform's per-host limits whatever the concurrency. New platforms are a separate task (`docs/adding-a-platform.md`).

## For an exploration agent (given a list of careers URLs)

1. Identify the platform from the URL or page source (see table above for URL shapes).
2. Add the entry (keep each file sorted by key, no duplicates; `tallo sources` validates all of them).
3. Run `pnpm --filter @tallo/runner tallo verify <platform>:<key> -n 5`. The board is good only if
   `listed > 0`, `warnings` is empty and the sample job looks right (US tech boards are the priority).
4. Dead or empty boards: do not add. Unknown platforms: note the URL in the PR description; a new platform
   is a separate task (`docs/adding-a-platform.md`).
5. Open one PR per batch with a table of what was added/rejected and why.

Company display name: the name users recognize, not the slug.

Skip: boards already removed here as dead (`git log -S'"key": "<key>"' -- sources/<platform>.json`), vendor demo and
test boards (`leverdemo*`, `ashby-embed-demo-org`, `example`, `testing`), and case variants of a configured key
(Lever and SmartRecruiters slugs are case-insensitive, so `McDonaldsCorporation` is `mcdonaldscorporation`). A live
account with nothing open (Workable answers 200 `[]`) is not added.
