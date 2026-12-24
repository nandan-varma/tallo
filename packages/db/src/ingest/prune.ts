import { and, isNotNull, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { jdKey } from "../blobs.ts";
import type { Db } from "../db.ts";
import { batch, CHUNK, changedRows, chunks, jsonIds, nowSeconds } from "../db.ts";
import { enqueueBlobGcStatements } from "../maintenance.ts";
import { jobs, runs } from "../schema.ts";
import { RETIRE_HASH_CHUNK } from "./internal.ts";

/** Default closed-job purge batch (the hourly caller passes its own tunable limit). */
export const PURGE_CLOSED_DEFAULT_LIMIT = 5000;
/** Jobs per D1 batch inside one purge call (its deletes and queue enqueue are one transaction). */
const PURGE_BATCH_JOBS = 1000;
export interface PurgeClosedPage {
  jobs: number;
  bytes: number;
  sampleKeys: string[];
}

/**
 * Delete one batch of jobs closed for over `days` (index-driven by `jobs_closed_idx`) in D1
 * batches of at most 1,000 jobs (each batch atomically deletes its page and enqueues the page's
 * distinct unreferenced description hashes into `blob_gc`). Hashes another job still references
 * are skipped after one indexed `jobs_jd_hash_idx` lookup per hash chunk via `json_each`. No R2
 * work happens here; blob GC deletes unreferenced descriptions later. Reports actually deleted
 * rows/bytes (from batch `changes`, not the selected page). `dryRun` only selects and reports.
 */
export async function purgeClosedPage(
  db: Db,
  {
    days = 30,
    now = nowSeconds(),
    limit = PURGE_CLOSED_DEFAULT_LIMIT,
    dryRun = false,
  }: { days?: number; now?: number; limit?: number; dryRun?: boolean } = {},
): Promise<PurgeClosedPage> {
  const cutoff = now - days * 86400;
  if (dryRun) {
    const stale = await db
      .select({ id: jobs.id, jdHash: jobs.jdHash, jdBytes: jobs.jdBytes })
      .from(jobs)
      .where(and(isNotNull(jobs.closedAt), lt(jobs.closedAt, cutoff)))
      .limit(limit);
    return {
      jobs: stale.length,
      bytes: stale.reduce((sum, j) => sum + j.jdBytes, 0),
      sampleKeys: stale.slice(0, 20).map((j) => jdKey(j.jdHash)),
    };
  }
  const result: PurgeClosedPage = { jobs: 0, bytes: 0, sampleKeys: [] };
  let attempted = 0;
  while (attempted < limit) {
    const stale = await db
      .select({ id: jobs.id, jdHash: jobs.jdHash, jdBytes: jobs.jdBytes })
      .from(jobs)
      .where(and(isNotNull(jobs.closedAt), lt(jobs.closedAt, cutoff)))
      .limit(Math.min(PURGE_BATCH_JOBS, limit - attempted));
    if (stale.length === 0) break;
    attempted += stale.length;
    const ids = stale.map((j) => j.id);
    const hashes = [...new Set(stale.map((j) => j.jdHash))];
    const referenced = new Set<string>();
    for (const part of chunks(hashes, RETIRE_HASH_CHUNK)) {
      const rows = await db
        .selectDistinct({ hash: jobs.jdHash })
        .from(jobs)
        .where(
          and(sql`${jobs.jdHash} IN ${jsonIds(part)}`, sql`${jobs.id} NOT IN ${jsonIds(ids)}`),
        );
      for (const row of rows) referenced.add(row.hash);
    }
    const orphanHashes = hashes.filter((h) => !referenced.has(h));
    const statements: BatchItem<"sqlite">[] = [
      // Guard the delete against a concurrent reopen: a row that reopened is kept.
      db
        .delete(jobs)
        .where(
          and(
            sql`${jobs.id} IN ${jsonIds(ids)}`,
            isNotNull(jobs.closedAt),
            lt(jobs.closedAt, cutoff),
          ),
        )
        .returning({ id: jobs.id }),
      ...enqueueBlobGcStatements(db, orphanHashes, now),
    ];
    const results = (await batch(db, statements)) as unknown[];
    const deleted = changedRows(results[0]);
    const selectedBytes = stale.reduce((sum, j) => sum + j.jdBytes, 0);
    let deletedBytes = selectedBytes;
    let kept = new Set<number>();
    if (deleted !== stale.length) {
      const survivors = await db
        .select({ id: jobs.id, jdBytes: jobs.jdBytes })
        .from(jobs)
        .where(sql`${jobs.id} IN ${jsonIds(ids)}`);
      kept = new Set(survivors.map((row) => row.id));
      const survivorBytes = survivors.reduce((sum, row) => sum + row.jdBytes, 0);
      deletedBytes = Math.max(0, selectedBytes - survivorBytes);
    }
    result.jobs += deleted;
    result.bytes += deletedBytes;
    for (const j of stale) {
      if (result.sampleKeys.length >= 20) break;
      if (!kept.has(j.id)) result.sampleKeys.push(jdKey(j.jdHash));
    }
  }
  return result;
}

/** Delete jobs closed for over `days` and return how many rows were actually deleted. */
export async function purgeClosed(
  db: Db,
  days = 30,
  now = nowSeconds(),
  limit = PURGE_CLOSED_DEFAULT_LIMIT,
): Promise<number> {
  return (await purgeClosedPage(db, { days, now, limit })).jobs;
}

/**
 * Delete runs older than the retention window (30 days), at most 1,000 per call. Operational
 * history only; the catalog's descriptions live in R2 and are never referenced by run rows.
 */
export async function pruneRuns(db: Db, now = nowSeconds()): Promise<{ runs: number }> {
  const expired = await db
    .select({ id: runs.id })
    .from(runs)
    .where(lt(runs.startedAt, now - RUN_RETENTION_SECONDS))
    .limit(1000);
  for (const ids of chunks(
    expired.map((row) => row.id),
    CHUNK,
  )) {
    await db.delete(runs).where(sql`${runs.id} IN ${jsonIds(ids)}`);
  }
  return { runs: expired.length };
}

const RUN_RETENTION_SECONDS = 30 * 86400;
