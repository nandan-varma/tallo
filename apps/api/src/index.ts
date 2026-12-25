import {
  drainBlobGc,
  meterD1,
  pruneRuns,
  purgeClosed,
  reapStaleRuns,
  rebuildDuplicates,
  refreshSiteStats,
  repairSchedule,
  saveHousekeepingRun,
  schema,
} from "@tallo/db";
import { drizzle } from "drizzle-orm/d1";
import { createApp } from "./app.ts";
import { housekeeping } from "./housekeeping.ts";
import { r2 } from "./r2.ts";

export interface Env {
  DB: D1Database;
  BLOBS: R2Bucket;
  INGEST_TOKEN: string;
  AWS_INGEST_TOKEN?: string;
  /** Host the public reads are refused on: the API's public custom domain. Unset: allowed (tests, local dev). */
  READS_BLOCKED_HOST?: string;
}

/** The /status snapshot is recomputed every 4h (its page is cached 12h, JSON 1h; liveness fails past 6h); the catalog count weekly. 15m of margin keeps an early tick on every fourth hour. */
const SITE_STATS_REFRESH_SECONDS = 4 * 3600 - 900;
const SITE_STATS_CATALOG_SECONDS = 7 * 24 * 3600;

const deps = (env: Env) => ({
  db: drizzle(meterD1(env.DB), { schema }),
  blobs: r2(env.BLOBS),
  ingestToken: env.INGEST_TOKEN,
  awsIngestToken: env.AWS_INGEST_TOKEN,
  readsBlockedHost: env.READS_BLOCKED_HOST,
});

// The env object is stable for the life of an isolate, so build the app once per env.
const apps = new WeakMap<Env, ReturnType<typeof createApp>>();
const appFor = (env: Env) => {
  const cached = apps.get(env);
  if (cached) return cached;
  const app = createApp(deps(env));
  apps.set(env, app);
  return app;
};

export default {
  fetch: (request, env, ctx) => appFor(env).fetch(request, env, ctx),
  /**
   * Hourly housekeeping: mark runs whose collector went silent as partial, purge closed jobs and drain blob GC,
   * prune old runs, regroup duplicate postings, repair stranded schedules and store /status (the snapshot itself
   * refreshes every 4h, the catalog recount weekly).
   */
  async scheduled(_event: ScheduledController, env: Env) {
    const { db, blobs } = deps(env);
    await housekeeping(
      {
        reapStaleRuns: () => reapStaleRuns(db),
        repairSchedule: () => repairSchedule(db),
        // Default 30 days and the wall clock; `limit` bounds the D1 writes this invocation spends.
        purgeClosed: (limit) => purgeClosed(db, undefined, undefined, limit),
        blobGc: (limit) => drainBlobGc(db, blobs, undefined, { limit }),
        pruneRuns: () => pruneRuns(db),
        regroupPage: (after) => rebuildDuplicates(db, undefined, { after }),
      },
      (event) => console.error(JSON.stringify({ job: "hourly", ...event })),
      (summary) => saveHousekeepingRun(db, summary),
    );
    // The /status snapshot: one stored row, the catalog count inside it repeated about daily. Its failure is not
    // the housekeeping's, and the page keeps the last stored row.
    await refreshSiteStats(db, undefined, {
      minIntervalSeconds: SITE_STATS_REFRESH_SECONDS,
      catalogEverySeconds: SITE_STATS_CATALOG_SECONDS,
    }).catch((error) =>
      console.error(
        JSON.stringify({
          job: "site-stats",
          error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        }),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
