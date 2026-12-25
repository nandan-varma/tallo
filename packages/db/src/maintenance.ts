import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { BlobStore } from "./blobs.ts";
import { jdKey } from "./blobs.ts";
import type { Db } from "./db.ts";
import { batch, changedRows, chunks, jsonIds, nowSeconds } from "./db.ts";
import {
  blobGc,
  type HousekeepingStep,
  housekeepingRuns,
  jobs,
  regroupProgress,
  regroupState,
} from "./schema.ts";

/** A queued description hash waits this long before GC may delete it (in-flight ingest settles first). */
export const BLOB_GC_DELAY_SECONDS = 3600;
/** R2 list page size (also the maximum one page returns). */
export const LIST_PAGE = 1000;
const SAMPLE_CAP = 20;
const HASH_CHUNK = 100;

export interface MaintenancePage {
  dryRun: boolean;
  counts: Record<string, number>;
  bytes: number;
  sampleKeys: string[];
  nextCursor: string | null;
}

/** Hash count per queue statement: keeps the bound JSON parameter well under D1's statement size cap. */
const BLOB_GC_INSERT_CHUNK = 1000;

/**
 * Insert one or more queue statements for the distinct hashes, refreshing queued_at on conflict.
 * Built through drizzle (not `db.run(sql)`): drizzle's D1 batch driver maps each item through its
 * prepared query's `stmt`, so a raw SQL item would fail there before reaching the binding.
 */
export function enqueueBlobGcStatements(
  db: Db,
  hashes: readonly string[],
  now: number,
): BatchItem<"sqlite">[] {
  const unique = [...new Set(hashes)];
  return chunks(unique, BLOB_GC_INSERT_CHUNK).map((part) =>
    db
      .insert(blobGc)
      // `WHERE true` disambiguates ON CONFLICT from a JOIN's ON clause after a SELECT source.
      .select(sql`SELECT value, ${now} FROM json_each(${JSON.stringify(part)}) WHERE true`)
      .onConflictDoUpdate({
        target: blobGc.hash,
        set: { queuedAt: sql`excluded.queued_at` },
      }),
  );
}

/** Queue description hashes for GC in one batch (one row write per distinct hash, conflicts ignored). */
export async function enqueueBlobGc(db: Db, hashes: readonly string[], now: number): Promise<void> {
  const statements = enqueueBlobGcStatements(db, hashes, now);
  if (statements.length > 0) await batch(db, statements);
}

export interface BlobGcResult {
  dryRun: boolean;
  selected: number;
  deleted: number;
  referenced: number;
  restored: number;
  repaired: number;
  missing: number;
  bytes: number;
  sampleKeys: string[];
}

/** Thrown when a GC chunk fails after R2 deletes: its queue rows are kept so a later drain retries/repairs. */
export class BlobGcError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BlobGcError";
  }
}

/**
 * How the GC stays safe without racing ingest:
 * - `blob_gc` rows are only eligible an hour after they were queued, so a run that uploaded a
 *   description and is about to call `applyJobs` has normally finished (and its row reference is
 *   visible) before GC ever looks.
 * - The reference lookup uses `jobs_jd_hash_idx` once per hash chunk.
 * - Bytes are still read before the delete and re-checked against `jobs` afterwards. If a concurrent
 *   `applyJobs` committed a row that reuses the hash between the first check and the delete, the
 *   bytes are put back (the same guarantee `purgeClosed` had). A row that commits even later is
 *   caught by `applyJobs`'s own post-batch re-check, which clears `sourceHash` and reports the hash
 *   so the runner re-uploads it.
 * - A ready hash that is still referenced but missing in R2 (a previous crash or a lost write) is
 *   repaired: the referencing rows get `source_hash = ''`, which makes the next diff re-send them and
 *   `applyJobs` check/re-upload the description. Its queue row is kept and `queued_at` refreshed so a
 *   later drain verifies the repair again (an in-flight changed-row applyJobs can overwrite
 *   `source_hash`); it is dropped only once a later drain sees the hash referenced and present in R2
 *   (or unreferenced and deleted).
 * - A chunk's queue rows are deleted only after every R2 read/delete/restore and DB repair in that
 *   chunk succeeded. Any failure throws `BlobGcError` leaving the chunk queued for the next drain.
 * Bytes are read (Class B, cheap) and Delete is free; Put happens only in that rare race.
 */
export async function drainBlobGc(
  db: Db,
  blobs: BlobStore,
  now = nowSeconds(),
  { limit = 1000, dryRun = false }: { limit?: number; dryRun?: boolean } = {},
): Promise<BlobGcResult> {
  const eligibleBefore = now - BLOB_GC_DELAY_SECONDS;
  const rows = await db
    .select({ hash: blobGc.hash })
    .from(blobGc)
    .where(lt(blobGc.queuedAt, eligibleBefore))
    .limit(limit);
  const hashes = rows.map((r) => r.hash);
  const result: BlobGcResult = {
    dryRun,
    selected: hashes.length,
    deleted: 0,
    referenced: 0,
    restored: 0,
    repaired: 0,
    missing: 0,
    bytes: 0,
    sampleKeys: [],
  };
  if (hashes.length === 0) return result;

  const referencedIn = async (part: string[]): Promise<Set<string>> =>
    new Set(
      (
        await db
          .selectDistinct({ hash: jobs.jdHash })
          .from(jobs)
          .where(sql`${jobs.jdHash} IN ${jsonIds(part)}`)
      ).map((r) => r.hash),
    );

  for (const part of chunks(hashes, HASH_CHUNK)) {
    try {
      const repairedHashes = new Set<string>();
      const active = await referencedIn(part);
      const referenced = part.filter((h) => active.has(h));
      const unreferenced = part.filter((h) => !active.has(h));
      result.referenced += referenced.length;
      if (result.sampleKeys.length < SAMPLE_CAP) {
        for (const h of unreferenced) {
          if (result.sampleKeys.length >= SAMPLE_CAP) break;
          result.sampleKeys.push(jdKey(h));
        }
      }
      // Referenced queue rows are normally dropped when the blob is present; if the blob is missing,
      // repair the referencing rows and keep/refresh the queue row so a later drain verifies it.
      if (referenced.length > 0) {
        const states = await Promise.all(
          referenced.map(async (hash) => ({ hash, present: await blobs.has(jdKey(hash)) })),
        );
        const missingReferenced = states.filter((s) => !s.present).map((s) => s.hash);
        for (const hash of missingReferenced) repairedHashes.add(hash);
        if (missingReferenced.length > 0) {
          if (result.sampleKeys.length < SAMPLE_CAP) {
            for (const h of missingReferenced) {
              if (result.sampleKeys.length >= SAMPLE_CAP) break;
              result.sampleKeys.push(jdKey(h));
            }
          }
          if (dryRun) {
            const rows = await db
              .select({ id: jobs.id })
              .from(jobs)
              .where(
                and(
                  sql`${jobs.jdHash} IN ${jsonIds(missingReferenced)}`,
                  sql`${jobs.sourceHash} != ''`,
                ),
              );
            result.repaired += rows.length;
          } else {
            const updated = await db
              .update(jobs)
              .set({ sourceHash: "" })
              .where(
                and(
                  sql`${jobs.jdHash} IN ${jsonIds(missingReferenced)}`,
                  sql`${jobs.sourceHash} != ''`,
                ),
              )
              .returning({ id: jobs.id });
            const rows = changedRows(updated, "blob GC repair");
            result.repaired += rows;
            console.error(
              JSON.stringify({
                job: "blob-gc",
                event: "repair-missing-referenced",
                hashes: missingReferenced.length,
                rows,
                sample: missingReferenced.slice(0, 10),
              }),
            );
          }
        }
      }
      if (dryRun) continue;
      if (unreferenced.length > 0) {
        const loaded = await Promise.all(
          unreferenced.map(async (hash) => ({ hash, bytes: await blobs.get(jdKey(hash)) })),
        );
        const present = loaded.filter(
          (entry): entry is { hash: string; bytes: Uint8Array } => entry.bytes !== null,
        );
        result.missing += loaded.length - present.length;
        if (present.length > 0) {
          await blobs.deleteMany(present.map((entry) => jdKey(entry.hash)));
          const raced = await referencedIn(present.map((entry) => entry.hash));
          for (const entry of present) {
            if (raced.has(entry.hash)) {
              await blobs.put(jdKey(entry.hash), entry.bytes);
              result.restored++;
            } else {
              result.deleted++;
              result.bytes += entry.bytes.byteLength;
            }
          }
        }
      }
      const drop = part.filter((h) => !repairedHashes.has(h));
      const queueStatements: BatchItem<"sqlite">[] = [];
      if (drop.length > 0)
        queueStatements.push(db.delete(blobGc).where(sql`${blobGc.hash} IN ${jsonIds(drop)}`));
      if (repairedHashes.size > 0)
        queueStatements.push(
          db
            .update(blobGc)
            .set({ queuedAt: now })
            .where(sql`${blobGc.hash} IN ${jsonIds([...repairedHashes])}`),
        );
      if (queueStatements.length > 0) await batch(db, queueStatements);
    } catch (error) {
      if (error instanceof BlobGcError) throw error;
      const cause = error instanceof Error ? error.message : String(error);
      throw new BlobGcError(
        `Blob GC chunk failed for ${part.length} hashes; queue rows kept: ${cause}`,
        error,
      );
    }
  }
  return result;
}

/**
 * One bounded page of `jd/` objects. Hashes referenced by no job are queued into `blob_gc` (not
 * deleted here): GC then waits its hour and re-checks references before deleting. `dryRun` only
 * lists and checks. No R2 writes beyond list.
 */
export async function sweepJdOrphans(
  db: Db,
  blobs: BlobStore,
  now = nowSeconds(),
  {
    dryRun = false,
    cursor = null,
    limit = LIST_PAGE,
  }: { dryRun?: boolean; cursor?: string | null; limit?: number } = {},
): Promise<MaintenancePage> {
  const page = await blobs.list({
    prefix: "jd/",
    ...(cursor ? { cursor } : {}),
    limit: Math.min(Math.max(1, limit), LIST_PAGE),
  });
  const entries = page.objects
    .map((object) => ({ ...object, hash: object.key.slice("jd/".length) }))
    .filter((entry) => entry.hash.length > 0);
  const referenced = new Set<string>();
  for (const part of chunks([...new Set(entries.map((entry) => entry.hash))], HASH_CHUNK)) {
    const rows = await db
      .selectDistinct({ hash: jobs.jdHash })
      .from(jobs)
      .where(sql`${jobs.jdHash} IN ${jsonIds(part)}`);
    for (const row of rows) referenced.add(row.hash);
  }
  const orphans = entries.filter((entry) => !referenced.has(entry.hash));
  if (!dryRun && orphans.length > 0) {
    await enqueueBlobGc(
      db,
      orphans.map((entry) => entry.hash),
      now,
    );
  }
  if (page.truncated && !page.cursor) throw new Error("R2 list was truncated without a cursor");
  return {
    dryRun,
    counts: {
      seen: page.objects.length,
      referenced: entries.length - orphans.length,
      orphans: orphans.length,
      queued: dryRun ? 0 : orphans.length,
    },
    bytes: orphans.reduce((sum, entry) => sum + entry.size, 0),
    sampleKeys: orphans.slice(0, SAMPLE_CAP).map((entry) => entry.key),
    nextCursor: page.truncated ? (page.cursor ?? null) : null,
  };
}

/** One upsert per hourly pass (`id` 1), with every step's outcome in the JSON summary. */
export async function saveHousekeepingRun(
  db: Db,
  run: { startedAt: number; finishedAt: number; ms: number; steps: HousekeepingStep[] },
): Promise<void> {
  const row = { id: 1, ...run };
  await db
    .insert(housekeepingRuns)
    .values(row)
    .onConflictDoUpdate({
      target: housekeepingRuns.id,
      set: {
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        ms: row.ms,
        steps: row.steps,
      },
    });
}

/** Persisted housekeeping outcomes plus the maintenance backlogs an operator checks before a sweep. */
export async function maintenanceStatus(db: Db, now = nowSeconds()) {
  const [gc] = await db
    .select({
      total: sql<number>`count(*)`,
      ready: sql<number>`coalesce(sum(CASE WHEN ${blobGc.queuedAt} < ${now - BLOB_GC_DELAY_SECONDS} THEN 1 ELSE 0 END), 0)`,
    })
    .from(blobGc);
  // Capped backlog: enough to tell the operator a purge is needed without reading every closed index entry.
  const closed = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(isNotNull(jobs.closedAt), lt(jobs.closedAt, now - 30 * 86400)))
    .limit(1000);
  const [housekeeping] = await db
    .select()
    .from(housekeepingRuns)
    .where(eq(housekeepingRuns.id, 1))
    .limit(1);
  const [regroup] = await db
    .select({ checkedAt: regroupState.checkedAt })
    .from(regroupState)
    .where(eq(regroupState.id, 1))
    .limit(1);
  const [progress] = await db
    .select({ cursor: regroupProgress.cursor })
    .from(regroupProgress)
    .where(eq(regroupProgress.id, 1))
    .limit(1);
  return {
    now,
    blobGc: {
      backlog: Number(gc?.total ?? 0),
      ready: Number(gc?.ready ?? 0),
      delaySeconds: BLOB_GC_DELAY_SECONDS,
    },
    closedOver30d: closed.length,
    regroup: {
      checkedAt: regroup?.checkedAt ?? null,
      ageSeconds: regroup ? Math.max(0, now - regroup.checkedAt) : null,
      cursor: progress?.cursor ?? null,
    },
    housekeeping: housekeeping
      ? {
          startedAt: housekeeping.startedAt,
          finishedAt: housekeeping.finishedAt,
          ms: housekeeping.ms,
          steps: housekeeping.steps,
        }
      : null,
  };
}
