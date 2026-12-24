#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { createPlatformLimiter } from "@tallo/collect";
import { needsLocalEgress } from "@tallo/contracts";
import { Command, InvalidArgumentError } from "commander";
import PQueue from "p-queue";
import pino from "pino";
import { createApi, type MaintenancePage } from "./api.ts";
import { discover, writeAccepted } from "./discover.ts";
import {
  CLOUD_STALE_HOURS,
  deadSources,
  dueSources,
  formatDead,
  LOCAL_EGRESS_STALE_HOURS,
  localEgressSources,
  parseShard,
} from "./due.ts";
import { createPooledFetch } from "./net.ts";
import { createCpuPool, defaultThreads } from "./pool.ts";
import { loadHot, loadSources, retirableSourceIds } from "./sources.ts";
import { registerSweep } from "./sweep/cli.ts";
import { syncSource } from "./sync.ts";
import { createVerifyLimiter, verifySource } from "./verify.ts";

try {
  process.loadEnvFile();
} catch {
  // No .env file; environment variables may still be set.
}

const SOURCES_DIR = fileURLToPath(new URL("../../../sources", import.meta.url));
/** The API's cap on configs per `POST /v1/admin/sources`. */
const REGISTER_CHUNK = 500;
const log = pino({
  level: process.env.LOG_LEVEL ?? "info",
  ...(process.stdout.isTTY ? { transport: { target: "pino-pretty" } } : {}),
});
/** One rule for every numeric flag and env var: a finite number at or above `min`. Rejects NaN. */
const toNumber = (label: string, raw: string, min: number): number => {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value < min)
    throw new Error(`${label} must be a number >= ${min}`);
  return value;
};
/** Commander argument parser for a numeric flag. Runs only when the flag is given. */
const numberFlag =
  (flag: string, min: number) =>
  (raw: string): number => {
    try {
      return toNumber(flag, raw, min);
    } catch (error) {
      throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
    }
  };
/** Env override read inside an action, so `tallo --help` never touches it. */
const envNumber = (name: string, min: number, fallback: number): number => {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : toNumber(name, raw, min);
};
const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};
const pick = (id: string) => {
  const source = loadSources(SOURCES_DIR).find((s) => s.id === id);
  if (!source) throw new Error(`Unknown source ${id}`);
  return source;
};

const program = new Command("tallo").description("Tallo collection runner");

program
  .command("sync")
  .description("Collect sources that are due and upload them")
  .option("-p, --platform <id>", "only this platform")
  .option("-s, --source <id>", "only this source, e.g. greenhouse:stripe")
  .option("-n, --limit <n>", "at most n sources", numberFlag("--limit", 1))
  .option(
    "--exclude-platform <id>",
    "skip this platform (repeatable; default: none excluded)",
    (id: string, previous: string[] = []) => [...previous, id],
  )
  .option(
    "-c, --concurrency <n>",
    "sources in parallel; stages of different boards overlap (default 16)",
    numberFlag("--concurrency", 1),
    16,
  )
  .option(
    "--threads <n>",
    "worker threads for hashing, HTML to text and gzip; 0 runs them on the main thread (env TALLO_THREADS, default min(4, cores-1))",
    numberFlag("--threads", 0),
  )
  .option(
    "--stale-hours <h>",
    `skip sources completed more recently than this (default ${CLOUD_STALE_HOURS}, or ${LOCAL_EGRESS_STALE_HOURS} with --local-egress)`,
    numberFlag("--stale-hours", 0),
  )
  .option(
    "--local-egress",
    'only boards with params.egress "local" (they need the Mac\'s network; the cloud never claims them)',
  )
  .option(
    "--per-host <n>",
    "max concurrent requests per host, shared by all sources (env TALLO_PER_HOST, default platform policy)",
    numberFlag("--per-host", 1),
  )
  .option(
    "--host-interval-ms <ms>",
    "min gap between request starts per host (env TALLO_HOST_INTERVAL_MS, default platform policy)",
    numberFlag("--host-interval-ms", 0),
  )
  .option(
    "--shard <i/n>",
    "only slice i of n (0-based, by a hash of the source id): run the same sync on n machines, each taking its own boards",
  )
  .option(
    "--skip-local-egress",
    'skip boards with params.egress "local" (for a runner that is not on the Mac\'s network)',
  )
  .option("--include-dead", "also sync boards marked dead after repeated 404s")
  .action(async (opts) => {
    // Validate all knobs before any network call (api.sources, startRun).
    const concurrency = opts.concurrency as number;
    const perHost =
      opts.perHost ?? (process.env.TALLO_PER_HOST ? envNumber("TALLO_PER_HOST", 1, 1) : undefined);
    const hostIntervalMs =
      opts.hostIntervalMs ??
      (process.env.TALLO_HOST_INTERVAL_MS ? envNumber("TALLO_HOST_INTERVAL_MS", 0, 0) : undefined);
    const threads =
      (opts.threads as number | undefined) ?? envNumber("TALLO_THREADS", 0, defaultThreads());
    const net = createPooledFetch();
    const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"), net.fetch);
    const state = new Map((await api.sources()).map((s) => [s.id, s]));
    const configured = loadSources(SOURCES_DIR);
    const staleHours =
      (opts.staleHours as number | undefined) ??
      (opts.localEgress ? LOCAL_EGRESS_STALE_HOURS : CLOUD_STALE_HOURS);
    const shard = opts.shard ? parseShard(opts.shard as string) : undefined;
    if (typeof shard === "string") throw new Error(shard);
    const base = opts.localEgress
      ? localEgressSources(configured)
      : opts.skipLocalEgress
        ? configured.filter((s) => !needsLocalEgress(s))
        : configured;
    const due = dueSources(base, state, {
      ...(shard ? { shard } : {}),
      ...(opts.platform ? { platform: opts.platform as string } : {}),
      ...(opts.excludePlatform ? { excludePlatforms: opts.excludePlatform as string[] } : {}),
      ...(opts.source ? { source: opts.source as string } : {}),
      includeDead: Boolean(opts.includeDead),
      cutoff: Date.now() / 1000 - staleHours * 3600,
      ...(opts.limit ? { limit: opts.limit as number } : {}),
    });
    log.info(
      { due: due.length, localEgress: Boolean(opts.localEgress), concurrency, threads },
      "starting sync",
    );
    const limiter = createPlatformLimiter({
      concurrency: perHost,
      gapMs: hostIntervalMs,
    });
    const cpu = threads > 0 ? createCpuPool(threads) : undefined;
    const queue = new PQueue({ concurrency });
    let failed = 0;
    await Promise.all(
      due.map((source) =>
        queue.add(async () => {
          try {
            const result = await syncSource(source, {
              api,
              log,
              limiter,
              fetch: net.fetch,
              ...(cpu ? { cpu } : {}),
              runnerId: process.env.TALLO_RUNNER_ID ?? hostname(),
              version: process.env.npm_package_version ?? "dev",
            });
            if (!result.listingComplete || !result.detailsComplete) failed++;
          } catch (error) {
            failed++;
            log.error({ source: source.id, error: String(error) }, "sync failed");
          }
        }),
      ),
    );
    await cpu?.close();
    await net.close();
    log.info({ sources: due.length, incomplete: failed, threads }, "sync finished");
    if (failed > 0) process.exitCode = 1;
  });

program
  .command("verify <source>")
  .description("Dry-run a source: list a sample, map it, report quality and unmapped fields")
  .option("-n, --sample <n>", "postings to sample", numberFlag("--sample", 1), 5)
  .option(
    "--full-list",
    "list the whole board to report completeness; fetch details only for the sample",
  )
  .option("--json", "machine-readable output")
  .action(async (id: string, opts) => {
    const net = createPooledFetch();
    const limiter = createVerifyLimiter();
    const result = await verifySource(
      pick(id),
      opts.sample,
      net.fetch,
      limiter,
      Boolean(opts.fullList),
    ).finally(() => net.close());
    console.log(JSON.stringify(result, null, opts.json ? 0 : 2));
  });

program
  .command("discover <file>")
  .description("Verify the boards behind a list of careers URLs (one per line, - for stdin)")
  .option("-n, --sample <n>", "postings to sample per board", numberFlag("--sample", 1), 3)
  .option("-c, --concurrency <n>", "boards verified at once", numberFlag("--concurrency", 1), 4)
  .option("--write", "add the boards that verify cleanly to sources/<platform>.json")
  .action(async (file: string, opts) => {
    const urls = readFileSync(file === "-" ? 0 : file, "utf8").split("\n");
    const net = createPooledFetch();
    // One limiter for all boards, so a platform's per-host limits hold however many verify at once.
    const limiter = createVerifyLimiter();
    const found = await discover(
      urls,
      loadSources(SOURCES_DIR).map((s) => s.id),
      (source) => verifySource(source, opts.sample, net.fetch, limiter),
      opts.concurrency,
    ).finally(() => net.close());
    if (opts.write) writeAccepted(SOURCES_DIR, found.accepted);
    console.log(
      JSON.stringify(
        {
          accepted: found.accepted.map((s) => s.id),
          rejected: found.rejected,
          unrecognized: found.unrecognized,
          alreadyConfigured: found.known,
          written: Boolean(opts.write),
        },
        null,
        2,
      ),
    );
  });

program
  .command("dedupe")
  .description("Regroup every posting (no refetching)")
  .action(async () => {
    const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
    let after: string | undefined;
    for (;;) {
      const { keys, changed, next } = await api.dedupeRebuild(true, after);
      log.info({ keys, changed }, "regrouped");
      if (!next) break;
      after = next;
    }
  });

const maintenanceApi = () => createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
const maintenance = program
  .command("maintenance")
  .description("One-off maintenance sweeps (dry-run previews first; bounded pages per call)");

maintenance
  .command("status")
  .description("Persisted housekeeping outcome and maintenance backlogs")
  .action(async () => {
    console.log(JSON.stringify(await maintenanceApi().maintenanceStatus(), null, 2));
  });

const maintenancePageOptions = (command: Command) =>
  command
    .option("--dry-run", "preview counts, bytes and sample keys without deleting or queueing")
    .option("--pages <n>", "at most n pages", numberFlag("--pages", 1), 1)
    .option("--limit <n>", "items per page", numberFlag("--limit", 1));

/** Follow list cursors for at most `pages` pages, logging one summary per page. */
async function maintenancePages(
  name: string,
  pages: number,
  run: (cursor: string | null) => Promise<MaintenancePage>,
): Promise<void> {
  let cursor: string | null = null;
  for (let page = 1; page <= pages; page++) {
    const result = await run(cursor);
    log.info({ command: `maintenance ${name}`, page, ...result }, "maintenance page");
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
}

maintenancePageOptions(
  maintenance
    .command("purge")
    .description("Purge closed jobs older than 30 days (catch-up for the hourly step)"),
).action(async (opts) => {
  const api = maintenanceApi();
  const dryRun = Boolean(opts.dryRun);
  const limit = (opts.limit as number | undefined) ?? 5000;
  for (let page = 1; page <= (opts.pages as number); page++) {
    const result = await api.maintenancePurge({ dryRun, limit });
    log.info({ command: "maintenance purge", page, ...result }, "maintenance page");
    if (dryRun || (result.counts.jobs ?? 0) < limit) break;
  }
});

maintenancePageOptions(
  maintenance
    .command("gc")
    .description("Drain the description blob GC queue (hashes queued more than an hour ago)"),
).action(async (opts) => {
  const api = maintenanceApi();
  const dryRun = Boolean(opts.dryRun);
  const limit = (opts.limit as number | undefined) ?? 1000;
  for (let page = 1; page <= (opts.pages as number); page++) {
    const result = await api.maintenanceBlobGc({ dryRun, limit });
    log.info({ command: "maintenance gc", page, ...result }, "maintenance page");
    if (dryRun || (result.counts.selected ?? 0) < limit) break;
  }
});

maintenancePageOptions(
  maintenance
    .command("scratch")
    .description("List work/ scratch and delete objects older than 24 h whose run is not running"),
).action(async (opts) => {
  const api = maintenanceApi();
  const dryRun = Boolean(opts.dryRun);
  const limit = (opts.limit as number | undefined) ?? 1000;
  await maintenancePages("scratch", opts.pages as number, (cursor) =>
    api.maintenanceScratch({ dryRun, limit, cursor }),
  );
});

maintenancePageOptions(
  maintenance
    .command("orphans")
    .description("Sweep unreferenced jd/ descriptions (queued to blob GC)"),
).action(async (opts) => {
  const api = maintenanceApi();
  const dryRun = Boolean(opts.dryRun);
  const limit = (opts.limit as number | undefined) ?? 1000;
  const pages = opts.pages as number;
  await maintenancePages("jd-orphans", pages, (cursor) =>
    api.maintenanceJdOrphans({ dryRun, limit, cursor }),
  );
});

maintenancePageOptions(
  maintenance
    .command("raw-packs")
    .description("One-off: delete all legacy raw/ run packs (paged R2 list; dry-run first)"),
).action(async (opts) => {
  const api = maintenanceApi();
  const dryRun = Boolean(opts.dryRun);
  const limit = (opts.limit as number | undefined) ?? 1000;
  await maintenancePages("raw-packs", opts.pages as number, (cursor) =>
    api.maintenanceRawPacks({ dryRun, limit, cursor }),
  );
});

program
  .command("sources")
  .description("List configured sources, or the boards the server has marked dead")
  .option("-p, --platform <id>")
  .option("--dead", "list dead boards (from the server) instead of configured sources")
  .action(async (opts) => {
    if (opts.dead) {
      const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
      const dead = deadSources(await api.sources()).filter(
        (s) => !opts.platform || s.id.startsWith(`${opts.platform}:`),
      );
      console.log(formatDead(dead));
      return;
    }
    const sources = loadSources(SOURCES_DIR).filter(
      (s) => !opts.platform || s.platform === opts.platform,
    );
    const counts = Object.entries(Object.groupBy(sources, (s) => s.platform)).map(
      ([p, list]) => `${p}: ${list?.length}`,
    );
    console.log(`${sources.length} sources\n${counts.join("\n")}`);
  });

program
  .command("revive <source...>")
  .description(
    "Clear the dead status and 404 count of boards marked dead by mistake; they are due again at once",
  )
  .action(async (ids: string[]) => {
    const configured = new Set(loadSources(SOURCES_DIR).map((s) => s.id));
    const unknown = ids.filter((id) => !configured.has(id));
    if (unknown.length) throw new Error(`Not in sources/: ${unknown.join(", ")}`);
    const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
    const { revived } = await api.reviveSources(ids);
    const missing = ids.filter((id) => !revived.includes(id));
    log.info({ revived, ...(missing.length ? { missing } : {}) }, "revived");
  });

program
  .command("abandon <source...>")
  .description(
    "Release boards whose collector process was stopped: their running runs become partial at once (closing nothing) instead of holding the board for 2 hours. Only for runs you know are dead.",
  )
  .action(async (ids: string[]) => {
    const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
    const { abandoned } = await api.abandonRuns(ids);
    log.info({ boards: ids.length, abandoned }, "abandoned");
  });

program
  .command("retire <source...>")
  .description(
    "Remove reviewed retired boards from the catalog; preserve historical runs and R2 objects",
  )
  .option("--dry-run", "preview affected sources, jobs and cleanup candidates without writing")
  .action(async (ids: string[], opts) => {
    const retired = retirableSourceIds(
      ids,
      loadSources(SOURCES_DIR).map((s) => s.id),
    );
    const dryRun = Boolean(opts.dryRun);
    const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
    let result = await api.retireSources(retired, dryRun);
    log.info(result, dryRun ? "retirement preview" : "retired");
    while (!dryRun && result.done === false) {
      result = await api.retireSources(retired, dryRun);
      log.info(result, "retired page");
    }
  });

program
  .command("register")
  .description(
    "Send sources/*.json and sources/hot.json to the API (the Worker collects from them)",
  )
  .action(async () => {
    const api = createApi(need("TALLO_API_URL"), need("TALLO_INGEST_TOKEN"));
    const sources = loadSources(SOURCES_DIR);
    const hot = loadHot(SOURCES_DIR, sources);
    let registered = 0;
    const skippedRetiring = new Set<string>();
    // The API takes at most 500 configs per call; every call carries the whole hot list.
    for (let i = 0; i < sources.length; i += REGISTER_CHUNK) {
      const result = await api.registerSources(sources.slice(i, i + REGISTER_CHUNK), hot);
      registered += result.registered;
      for (const id of result.skippedRetiring ?? []) skippedRetiring.add(id);
    }
    if (skippedRetiring.size > 0)
      log.warn({ skippedRetiring: [...skippedRetiring].sort() }, "skipped retiring sources");
    log.info({ sources: sources.length, hot: hot.length, registered }, "registered");
  });

registerSweep(program, {
  log,
  need,
  loadSources: () => loadSources(SOURCES_DIR),
  numberFlag: (flag, min) => numberFlag(flag, min),
});

await program.parseAsync();
