# CLAUDE.md

Tallo is a public, read-only job-search API and a small web search page. It collects job postings from company
ATS boards and links straight to the employer's application. The database stores what sources state; relevance is
judged by whoever reads the results (a person, or their own AI). Nothing personal is stored. The design keeps the
door open to other occupations and countries.

Read `docs/PROGRESS.md` first when resuming: what exists, what is settled, what is accepted as a limit.

## Shape

pnpm workspace, TypeScript everywhere, no build step (Node runs `.ts`; Wrangler/Vite bundle).

| Path                 | Role                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts` | Shared types and zod schemas. Pure data. Never edited to add a platform.                                                                                          |
| `packages/http`      | Outbound HTTP (ky + p-queue): retries, per-host limits, https/allowlist/SSRF guard, size caps.                                                                    |
| `packages/catalog`   | Pure normalization: HTML→text, hashing, dedupe keys, `prepareJob`. Derives nothing from text (no heuristics).                                                     |
| `packages/platforms` | One folder per ATS: `list` + optional `detail` + pure `map` + `fingerprint`. Registered in `src/index.ts`.                                                        |
| `packages/collect`   | The one collection engine (`collectSource`: list → `POST /v1/runs` → details → jobs/blobs → finalize), the HTTP ingest client with batched leases, per-host limiters. Used by the runner and the canary. |
| `packages/db`        | Drizzle schema + migrations (`drizzle/`), `ingest/` (`start.ts`, `runs.ts`, `apply.ts`, `finish.ts`, `retire.ts`, `prune.ts`) + `dedupe.ts` (catalog writes), `queries.ts`, `BlobStore`. |
| `apps/api`           | Hono Worker: public read API (`/v1/search`, `/v1/jobs/:id`, `/v1/jobs/:id/description`, no auth) + ingest/admin (INGEST_TOKEN). D1 + R2.                          |
| `apps/web`           | Astro SSR pages (homepage search, `/status`, `/llms.txt`) and the public proxy `/v1/*` (allowlist, rate limit, edge cache). Talks to the API via service binding. |
| `apps/runner`        | Mac CLI (`tallo sync`, `verify`, `register`, `sweep`, ...). Collects every board; the menu-bar app runs the sweep.                                           |
| `apps/aws`           | AWS daily canary Lambda (`src/canary.ts`): claims ≤20 boards, collects them, alarms on failure; see `infra/aws/README.md`. |
| `apps/mac`           | macOS menu-bar app (SwiftUI, Liquid Glass) that runs `tallo sweep` and shows its state; pauses on sleep, offline, heat. Not a pnpm package: see its README.      |
| `infra/aws`          | Terraform for the canary: one Lambda, its EventBridge schedule (`schedules_enabled`), one alarm and SNS email.               |
| `scripts/`           | `smoke.ts` release smoke test, `liveness.ts` daily liveness check, `backup-d1.sh` D1 export.                                 |
| `sources/*.json`     | Board configs, one array per platform. Reviewed, trusted configuration.                                                                                         |

## Invariants

These keep the data correct; each is covered by tests. Everything else is judgment: do what is best for Tallo.

1. **A failed or partial run never closes jobs.** Closure needs a complete, non-empty (or authoritatively empty)
   listing, then `CLOSE_AFTER_ABSENT_RUNS` (2) complete absences. A platform that cannot finish listing throws or
   returns `complete: false`. (`packages/db/test/ingest-correctness.test.ts`, `validator.test.ts`)
2. **Catalog writes go through `packages/db/src`** (`ingest/`, `dedupe.ts`). D1 has no interactive transactions:
   multi-statement writes use `batch()`, and a statement binds at most ~100 params (`json_each` for id lists).
3. **Requests go only to configured hosts.** Never fetch a user-supplied URL; every request passes the platform's
   `hosts` allowlist. (`packages/http/test/http.test.ts`)
4. **No personal data in Cloudflare.** The catalog holds what sources state about jobs, nothing per person. Raw
   details (which can name recruiters) stay in the Mac runner's local cache.
5. **Facts are what the source stated.** Fields come from structured source data through exact lookups (ISO tables,
   documented enums, strict date formats); unknown stays NULL. Nothing is guessed from free text.
   (`packages/platforms/test/facts-only.test.ts`, `map-snapshots.test.ts`)

Practical notes: `map` reads fields explicitly (no spreads) so `tallo verify` can list unread ones; changing a
platform's `map` bumps its `version` (catalog-wide changes bump `PREPARE_VERSION`), and the next sync re-maps from
the runner's detail cache. D1 holds lean rows; descriptions are gzip in R2. The schema lives in
`packages/db/src/schema.ts`; generate migrations with `pnpm --filter @tallo/db exec drizzle-kit generate` (FTS is a
custom migration).

## Commands

```
pnpm check                      # lint + typecheck + tests (run before every commit)
pnpm release                    # check, migrate D1, deploy API then web, smoke test (scripts/smoke.ts)
pnpm test                       # vitest, all packages
pnpm fix                        # biome autofix
pnpm --filter @tallo/runner tallo sync -p greenhouse -n 20     # collect + upload (needs TALLO_* env)
pnpm --filter @tallo/runner tallo verify greenhouse:stripe     # dry-run quality report
pnpm --filter @tallo/api dev     # local Worker (D1/R2 emulated)
pnpm --filter @tallo/web dev     # Astro dev server
```

Env (runner, `apps/runner/.env`): `TALLO_API_URL`, `TALLO_INGEST_TOKEN`, optional `TALLO_RUNNER_ID` and
`TALLO_RUNNER_KEY` (skips the zone's per-IP limit; see `docs/runbook.md`).
Secrets live in Wrangler secrets / `.dev.vars` / `.env`, all gitignored. Never commit a token.

## Conventions

- Small, plain code. Prefer a library to hand-rolled machinery. No abstraction without a second user.
- Relative imports use the `.ts` extension. `erasableSyntaxOnly`: no enums, no constructor parameter properties.
- Biome formats and lints (`.astro` files are excluded; keep them tidy by hand).
- UI: compose from `apps/web/src/components` (reusable React components rendered server-side, no hydration)
  built on shadcn primitives (`pnpm dlx shadcn@latest add <name>` inside `apps/web`). Pages stay thin. Prefer
  native HTML forms and links over client state; add `client:*` only when interactivity truly needs it.
- Tests sit next to the package (`test/`), use recorded fixtures for platforms, and fake `Http`/`fetch`
  instead of the network. Live checks go through `tallo verify`, not the test suite.
- Commit messages: imperative, no AI attribution lines. Work on a branch and open a PR.

## Deeper docs

`docs/architecture.md` (design, data model, protocol) · `docs/adding-a-platform.md` ·
`docs/adding-sources.md` · `docs/runbook.md` (deploy, secrets, schedule) · `docs/platforms.md` (status) ·
`docs/decisions.md` (why).
