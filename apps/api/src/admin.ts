import { zValidator } from "@hono/zod-validator";
import { RETIRE_MAX_SOURCES, type SourceConfig } from "@tallo/contracts";
import {
  type BlobStore,
  collectStatus,
  type Db,
  drainBlobGc,
  maintenanceStatus,
  PURGE_CLOSED_DEFAULT_LIMIT,
  purgeClosedPage,
  reapStaleRuns,
  refreshSiteStats,
  registerSources,
  retireSources,
  reviveSources,
  stripInferredFacts,
  sweepJdOrphans,
  sweepRawOrphans,
  sweepScratch,
} from "@tallo/db";
import { platformFor } from "@tallo/platforms";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { type CollectEnv, enqueueNamed } from "./collect.ts";

const param = z.union([z.string(), z.number(), z.boolean()]);
const sourceSchema = z.object({
  id: z.string().min(3).max(200),
  platform: z.string().min(1).max(50),
  key: z.string().min(1).max(300),
  company: z.string().min(1).max(200),
  params: z.record(z.string(), param).default({}),
});

/** Reviewed board configs and the hot list, posted by `tallo register`. At most 500 per call. */
const registerSchema = z.object({
  sources: z.array(sourceSchema).min(1).max(500),
  hot: z.array(z.string().min(3).max(200)).max(500).default([]),
});
const collectSchema = z.object({
  sources: z.array(z.string().min(3).max(200)).min(1).max(100),
});
const reviveSchema = collectSchema;
/** An explicit `dryRun` is required: an operator must state whether the preview or the write is meant. */
const retireSchema = z.object({
  sources: z.array(z.string().min(3).max(200)).min(1).max(RETIRE_MAX_SOURCES),
  dryRun: z.boolean(),
});
const maintenancePurgeSchema = z.object({
  dryRun: z.boolean(),
  limit: z.number().int().min(1).max(5_000).optional(),
});
const maintenanceGcSchema = z.object({
  dryRun: z.boolean(),
  limit: z.number().int().min(1).max(3_000).optional(),
});
const maintenancePageSchema = z.object({
  dryRun: z.boolean(),
  limit: z.number().int().min(1).max(1_000).optional(),
  cursor: z.string().max(4096).nullable().optional(),
});
const inferredSchema = z.object({
  dryRun: z.boolean(),
  sources: z.array(z.string().min(1).max(200)).max(100).optional(),
  after: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

/**
 * Board registration and staged collection. Writes need the ingest token. Configs are trusted:
 * they come from the reviewed `sources/` files, never from a URL, and every platform validates its own.
 */
export function adminRoutes({
  db,
  blobs,
  write,
  collect,
}: {
  db: Db;
  blobs: BlobStore;
  write: MiddlewareHandler;
  collect?: CollectEnv;
}) {
  const routes = new Hono();

  routes.post("/v1/admin/sources", write, zValidator("json", registerSchema), async (c) => {
    const { sources, hot } = c.req.valid("json");
    const configs: SourceConfig[] = [];
    for (const source of sources) {
      if (source.id !== `${source.platform}:${source.key}`)
        return c.json({ error: `Source id must be ${source.platform}:${source.key}` }, 400);
      try {
        platformFor(source); // unknown platform, or a key the platform rejects
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "Invalid source" }, 400);
      }
      configs.push(source);
    }
    return c.json(await registerSources(db, configs, new Set(hot)));
  });

  routes.post("/v1/admin/collect", write, zValidator("json", collectSchema), async (c) => {
    if (!collect) return c.json({ error: "Collection is not configured" }, 503);
    const { sources } = c.req.valid("json");
    const { enqueued } = await enqueueNamed(collect, sources);
    return c.json({ requested: sources.length, enqueued });
  });

  /** Clear a board's dead status and 404 streak, and make it due now. */
  routes.post("/v1/admin/sources/revive", write, zValidator("json", reviveSchema), async (c) => {
    const { sources } = c.req.valid("json");
    return c.json({ revived: await reviveSources(db, sources) });
  });

  routes.post("/v1/admin/sources/retire", write, zValidator("json", retireSchema), async (c) => {
    const { sources, dryRun } = c.req.valid("json");
    return c.json(await retireSources(db, sources, { dryRun, blobs }));
  });

  /**
   * One-off cleanup of historical text-heuristic values stored with `inferred: true` in job facts. Pages are
   * bounded by `after`/`limit`; call with `dryRun: true` first, then `dryRun: false` until `next` is null. `sources`
   * limits the scan to the boards that own them (index seek). Only `jobs.facts` is rewritten.
   */
  routes.post("/v1/admin/inferred", write, zValidator("json", inferredSchema), async (c) => {
    const { dryRun, sources, after, limit } = c.req.valid("json");
    return c.json(await stripInferredFacts(db, { dryRun, sources, after, limit }));
  });

  /**
   * Release boards whose collector process was stopped: their `running` runs become partial now (closing nothing, and
   * counted as a failed run like the hourly reaper does) instead of holding the board for the 2 hour lease. Only for
   * runs the operator knows are dead: a live run that is abandoned finishes into a run that is no longer running.
   */
  routes.post("/v1/admin/runs/abandon", write, zValidator("json", reviveSchema), async (c) => {
    const { sources } = c.req.valid("json");
    return c.json({ abandoned: await reapStaleRuns(db, undefined, { sources, leaseSeconds: 0 }) });
  });

  /**
   * Store the /status snapshot now instead of at the next hourly cron. `force=1` also recounts the whole catalog (about
   * 1.5M rows read) even when the stored count is under a day old; without it the stored count is reused.
   */
  routes.post("/v1/admin/site-stats/refresh", write, async (c) => {
    const stats = await refreshSiteStats(db, undefined, { force: c.req.query("force") === "1" });
    return c.json({ asOf: stats.asOf, catalogAsOf: stats.catalogAsOf, openJobs: stats.openJobs });
  });

  routes.get("/v1/admin/collect/status", write, async (c) => {
    const status = await collectStatus(db, Math.floor((collect?.now?.() ?? Date.now()) / 1000));
    return c.json({ enabled: collect?.enabled ?? false, ...status });
  });

  /** Persisted hourly housekeeping summary and current maintenance backlogs. */
  routes.get("/v1/admin/maintenance/status", write, async (c) =>
    c.json(await maintenanceStatus(db)),
  );

  /** Operator catch-up for the closed-job purge; same code as the hourly step, caller-chosen limit. */
  routes.post(
    "/v1/admin/maintenance/purge",
    write,
    zValidator("json", maintenancePurgeSchema),
    async (c) => {
      const { dryRun, limit } = c.req.valid("json");
      const result = await purgeClosedPage(db, {
        dryRun,
        limit: limit ?? PURGE_CLOSED_DEFAULT_LIMIT,
      });
      return c.json({
        dryRun,
        counts: { jobs: result.jobs },
        bytes: result.bytes,
        sampleKeys: result.sampleKeys,
        nextCursor: null,
      });
    },
  );

  /** Drain one bounded page of `blob_gc` (hashes queued > 1 h ago). */
  routes.post(
    "/v1/admin/maintenance/blob-gc",
    write,
    zValidator("json", maintenanceGcSchema),
    async (c) => {
      const { dryRun, limit } = c.req.valid("json");
      const result = await drainBlobGc(db, blobs, undefined, { limit: limit ?? 1000, dryRun });
      return c.json({
        dryRun,
        counts: {
          selected: result.selected,
          deleted: result.deleted,
          referenced: result.referenced,
          restored: result.restored,
          repaired: result.repaired,
          missing: result.missing,
        },
        bytes: result.bytes,
        sampleKeys: result.sampleKeys,
        nextCursor: null,
      });
    },
  );

  /** One bounded page of `jd/` objects with no job reference; queues orphan hashes to `blob_gc`. */
  routes.post(
    "/v1/admin/maintenance/jd-orphans",
    write,
    zValidator("json", maintenancePageSchema),
    async (c) => {
      const { dryRun, limit, cursor } = c.req.valid("json");
      return c.json(
        await sweepJdOrphans(db, blobs, undefined, {
          dryRun,
          limit: limit ?? 1000,
          cursor: cursor ?? null,
        }),
      );
    },
  );

  /** One bounded page of `raw/` objects older than 7 days with no `runs.raw_key` reference. */
  routes.post(
    "/v1/admin/maintenance/raw-orphans",
    write,
    zValidator("json", maintenancePageSchema),
    async (c) => {
      const { dryRun, limit, cursor } = c.req.valid("json");
      return c.json(
        await sweepRawOrphans(db, blobs, undefined, {
          dryRun,
          limit: limit ?? 1000,
          cursor: cursor ?? null,
        }),
      );
    },
  );

  /** One bounded `work/` scratch page; `dryRun` reports without deleting. */
  routes.post(
    "/v1/admin/maintenance/scratch",
    write,
    zValidator("json", maintenancePageSchema),
    async (c) => {
      const { dryRun, limit, cursor } = c.req.valid("json");
      const result = await sweepScratch(db, blobs, undefined, {
        dryRun,
        cursor: cursor ?? null,
        pages: 1,
        persist: false,
        pageSize: limit,
      });
      return c.json({
        dryRun,
        counts: { seen: result.seen, eligible: result.eligible, deleted: result.deleted },
        bytes: result.bytes,
        sampleKeys: result.sampleKeys,
        nextCursor: result.nextCursor,
      });
    },
  );

  return routes;
}
