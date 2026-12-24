import {
  RETIRE_MAX_ROWS,
  RETIRE_MAX_SOURCES,
  type RetireResult,
  STALE_HIDE_DAYS,
} from "@tallo/contracts";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db.ts";
import { batch, changedRows, chunks, jsonIds, nowSeconds } from "../db.ts";
import { regroup } from "../dedupe.ts";
import { IngestError } from "../ingest-error.ts";
import { enqueueBlobGcStatements } from "../maintenance.ts";
import { jobs, runs, sources } from "../schema.ts";
import { RETIRE_HASH_CHUNK } from "./internal.ts";

const RETIRE_PAGE_JOBS = 1000;

export interface RetirePageResult extends RetireResult {
  /** Present for paged retirement: false when more pages remain, true on the final page. */
  done?: boolean;
  /** Remaining jobs across the requested sources after a page. */
  remaining?: number;
}

/** Dry-run totals over every remaining job/hash of the requested sources, paged by source. */
async function retireTotals(db: Db, sourceIds: string[]) {
  let jobCount = 0;
  const hashes = new Set<string>();
  for (const sourceId of sourceIds) {
    let lastPosting = "";
    for (;;) {
      const rows = await db
        .select({ postingId: jobs.postingId, jdHash: jobs.jdHash })
        .from(jobs)
        .where(and(eq(jobs.sourceId, sourceId), sql`${jobs.postingId} > ${lastPosting}`))
        .orderBy(jobs.postingId)
        .limit(RETIRE_PAGE_JOBS);
      if (rows.length === 0) break;
      for (const row of rows) {
        jobCount++;
        hashes.add(row.jdHash);
      }
      lastPosting = rows.at(-1)!.postingId;
      if (rows.length < RETIRE_PAGE_JOBS) break;
    }
  }
  const referenced = new Set<string>();
  for (const part of chunks([...hashes], RETIRE_HASH_CHUNK)) {
    const rows = await db
      .selectDistinct({ hash: jobs.jdHash })
      .from(jobs)
      .where(
        and(
          sql`${jobs.jdHash} IN ${jsonIds(part)}`,
          sql`${jobs.sourceId} NOT IN ${jsonIds(sourceIds)}`,
        ),
      );
    for (const row of rows) referenced.add(row.hash);
  }
  return {
    jobs: jobCount,
    orphanJdHashes: [...hashes].filter((h) => !referenced.has(h)),
  };
}

/** One bounded page (≤1,000 jobs) of a retirement that is over the legacy cap. */
async function retirePage(db: Db, sourceIds: string[], now: number): Promise<RetirePageResult> {
  const rows = await db
    .select({ id: jobs.id, jdHash: jobs.jdHash, key: jobs.dedupeKey })
    .from(jobs)
    .where(sql`${jobs.sourceId} IN ${jsonIds(sourceIds)}`)
    .orderBy(jobs.sourceId, jobs.postingId)
    .limit(RETIRE_PAGE_JOBS + 1);
  const page = rows.slice(0, RETIRE_PAGE_JOBS);
  const hasMore = rows.length > RETIRE_PAGE_JOBS;
  const pageIds = page.map((j) => j.id);
  let deleteIds = pageIds;
  let hashes = [...new Set(page.map((j) => j.jdHash))];
  let keys = [...new Set(page.flatMap((j) => (j.key === null ? [] : [j.key])))];
  if (!hasMore) {
    // Final page: delete by source_id, so take every remaining row's id, hash and key.
    const remaining = await db
      .select({ id: jobs.id, jdHash: jobs.jdHash, key: jobs.dedupeKey })
      .from(jobs)
      .where(sql`${jobs.sourceId} IN ${jsonIds(sourceIds)}`);
    deleteIds = remaining.map((j) => j.id);
    hashes = [...new Set(remaining.map((j) => j.jdHash))];
    keys = [...new Set(remaining.flatMap((j) => (j.key === null ? [] : [j.key])))];
  }
  const referenced = new Set<string>();
  for (const part of chunks(hashes, RETIRE_HASH_CHUNK)) {
    const kept = await db
      .selectDistinct({ hash: jobs.jdHash })
      .from(jobs)
      .where(
        and(
          sql`${jobs.jdHash} IN ${jsonIds(part)}`,
          sql`${jobs.sourceId} NOT IN ${jsonIds(sourceIds)}`,
        ),
      );
    for (const row of kept) referenced.add(row.hash);
  }
  const orphanJdHashes = hashes.filter((h) => !referenced.has(h));
  const statements: BatchItem<"sqlite">[] = [];
  let deleteIndex = -1;
  if (hasMore) {
    // Unlink before deleting canonicals so a failed regroup can never hide surviving listings.
    if (pageIds.length > 0)
      statements.push(
        db
          .update(jobs)
          .set({ dupOf: null, updatedAt: now })
          .where(
            and(
              isNotNull(jobs.dupOf),
              sql`${jobs.dupOf} IN ${jsonIds(pageIds)}`,
              sql`${jobs.sourceId} NOT IN ${jsonIds(sourceIds)}`,
            ),
          ),
      );
    deleteIndex = statements.length;
    statements.push(
      db
        .delete(jobs)
        .where(sql`${jobs.id} IN ${jsonIds(pageIds)}`)
        .returning({ id: jobs.id }),
    );
    if (orphanJdHashes.length > 0)
      statements.push(...enqueueBlobGcStatements(db, orphanJdHashes, now));
    // Mid-retirement: explicit status keeps the schedule/collector away while pages remain.
    statements.push(
      db
        .update(sources)
        .set({ status: "retiring" })
        .where(sql`${sources.id} IN ${jsonIds(sourceIds)}`),
    );
  } else {
    if (deleteIds.length > 0)
      statements.push(
        db
          .update(jobs)
          .set({ dupOf: null, updatedAt: now })
          .where(
            and(
              isNotNull(jobs.dupOf),
              sql`${jobs.dupOf} IN ${jsonIds(deleteIds)}`,
              sql`${jobs.sourceId} NOT IN ${jsonIds(sourceIds)}`,
            ),
          ),
      );
    deleteIndex = statements.length;
    // Final page: delete every remaining job of the retiring sources by source_id (small-path shape).
    statements.push(
      db
        .delete(jobs)
        .where(sql`${jobs.sourceId} IN ${jsonIds(sourceIds)}`)
        .returning({ id: jobs.id }),
    );
    if (orphanJdHashes.length > 0)
      statements.push(...enqueueBlobGcStatements(db, orphanJdHashes, now));
    statements.push(
      db.delete(runs).where(sql`${runs.sourceId} IN ${jsonIds(sourceIds)}`),
      db.delete(sources).where(sql`${sources.id} IN ${jsonIds(sourceIds)}`),
    );
  }
  const results = (await batch(db, statements)) as unknown[];
  const deleted = deleteIndex >= 0 ? changedRows(results[deleteIndex], "retire delete") : 0;
  if (keys.length > 0) await regroup(db, keys, now - STALE_HIDE_DAYS * 86400);
  let remaining = 0;
  if (hasMore) {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(jobs)
      .where(sql`${jobs.sourceId} IN ${jsonIds(sourceIds)}`);
    remaining = Number(row?.count ?? 0);
  }
  return {
    sources: sourceIds,
    jobs: deleted,
    orphanJdHashes,
    dryRun: false,
    done: !hasMore,
    remaining,
  };
}

/**
 * Explicit operator retirement, after removing reviewed boards from sources/. Small sources keep
 * historical runs for audit (cleanup is retention's job, see `pruneRuns`).
 * Sources over `RETIRE_MAX_ROWS` jobs or runs (or already marked `retiring`) retire through bounded
 * pages of ≤1,000 jobs (`done:false, remaining`), with the source marked `retiring` while pages
 * remain; the final page removes the source row and run history. Re-calling continues/is idempotent;
 * dryRun reports the full remaining totals without writing.
 */
export async function retireSources(
  db: Db,
  requested: string[],
  { dryRun = false, now = nowSeconds() }: { dryRun?: boolean; now?: number } = {},
): Promise<RetirePageResult> {
  const ids = [...new Set(requested)];
  if (ids.length > RETIRE_MAX_SOURCES)
    throw new IngestError(409, `Retire at most ${RETIRE_MAX_SOURCES} reviewed sources per request`);
  const resultWith = (
    sourceIds: string[],
    jobCount: number,
    orphanJdHashes: string[],
  ): RetireResult => ({ sources: sourceIds, jobs: jobCount, orphanJdHashes, dryRun });
  if (ids.length === 0) return resultWith([], 0, []);
  const selected = await db
    .select({ id: sources.id, status: sources.status })
    .from(sources)
    .where(sql`${sources.id} IN ${jsonIds(ids)}`);
  const sourceIds = selected.map((s) => s.id).sort();
  // Unknown and already-retired ids are idempotent; only boards still in the catalog are acted on.
  if (sourceIds.length === 0) return resultWith([], 0, []);
  const running = await db
    .select({ id: runs.id, sourceId: runs.sourceId })
    .from(runs)
    .where(and(sql`${runs.sourceId} IN ${jsonIds(sourceIds)}`, eq(runs.status, "running")))
    .limit(1);
  if (running[0])
    throw new IngestError(
      409,
      `Source ${running[0].sourceId} has a running run (${running[0].id})`,
    );
  const midRetirement = selected.some((s) => s.status === "retiring");
  let removed: { id: number; hash: string; key: string | null }[] = [];
  let history: { id: string }[] = [];
  let overCap = midRetirement;
  if (!midRetirement) {
    history = await db
      .select({ id: runs.id })
      .from(runs)
      .where(sql`${runs.sourceId} IN ${jsonIds(sourceIds)}`)
      .orderBy(runs.startedAt, runs.id)
      .limit(RETIRE_MAX_ROWS + 1);
    removed = await db
      .select({ id: jobs.id, hash: jobs.jdHash, key: jobs.dedupeKey })
      .from(jobs)
      .where(sql`${jobs.sourceId} IN ${jsonIds(sourceIds)}`)
      .orderBy(jobs.id)
      .limit(RETIRE_MAX_ROWS + 1);
    overCap = removed.length > RETIRE_MAX_ROWS || history.length > RETIRE_MAX_ROWS;
  }
  if (overCap) {
    if (dryRun) {
      const totals = await retireTotals(db, sourceIds);
      return {
        sources: sourceIds,
        jobs: totals.jobs,
        orphanJdHashes: totals.orphanJdHashes,
        dryRun: true,
        done: false,
        remaining: totals.jobs,
      };
    }
    return retirePage(db, sourceIds, now);
  }
  const hashes = [...new Set(removed.map((j) => j.hash))];
  const referenced = new Set<string>();
  for (const part of chunks(hashes, RETIRE_HASH_CHUNK)) {
    const kept = await db
      .selectDistinct({ hash: jobs.jdHash })
      .from(jobs)
      .where(
        and(
          sql`${jobs.jdHash} IN ${jsonIds(part)}`,
          sql`${jobs.sourceId} NOT IN ${jsonIds(sourceIds)}`,
        ),
      );
    for (const row of kept) referenced.add(row.hash);
  }
  const result = resultWith(
    sourceIds,
    removed.length,
    hashes.filter((h) => !referenced.has(h)),
  );
  if (dryRun) return result;
  const statements: BatchItem<"sqlite">[] = [
    // Unlink before deleting canonicals so a failed regroup can never hide surviving listings.
    db
      .update(jobs)
      .set({ dupOf: null, updatedAt: now })
      .where(
        and(
          isNotNull(jobs.dupOf),
          sql`${jobs.dupOf} IN ${jsonIds(removed.map((j) => j.id))}`,
          sql`${jobs.sourceId} NOT IN ${jsonIds(sourceIds)}`,
        ),
      ),
    db.delete(jobs).where(sql`${jobs.sourceId} IN ${jsonIds(sourceIds)}`),
    db.delete(sources).where(sql`${sources.id} IN ${jsonIds(sourceIds)}`),
  ];
  if (result.orphanJdHashes.length > 0)
    statements.push(...enqueueBlobGcStatements(db, result.orphanJdHashes, now));
  await batch(db, statements);
  // A surviving duplicate becomes the next canonical; the helper owns that choice and its cursor.
  const keys = [...new Set(removed.flatMap((j) => (j.key === null ? [] : [j.key])))];
  await regroup(db, keys, now - STALE_HIDE_DAYS * 86400);
  return result;
}
