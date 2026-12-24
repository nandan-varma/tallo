import { boundFacts } from "@tallo/catalog";
import type { ApplyResult, JobFacts } from "@tallo/contracts";
import { titleTokens as tokenizeTitle } from "@tallo/contracts";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { BlobStore } from "../blobs.ts";
import { jdKey } from "../blobs.ts";
import type { Db } from "../db.ts";
import { batch, chunks, jsonIds, nowSeconds } from "../db.ts";
import { IngestError } from "../ingest-error.ts";
import { companies, jobs, runs, sources, titleTokens } from "../schema.ts";
import { same } from "./internal.ts";

/** Description hashes checked per purge lookup (one statement each). */
const HASH_CHUNK = 100;

export type { ApplyResult } from "@tallo/contracts";

/**
 * Upsert a batch of jobs. Postings whose JD blob is not stored yet are skipped and reported.
 * A stored row is rewritten only in the columns that changed: SQLite rewrites every index and fires every
 * `AFTER UPDATE OF` trigger for a column named in SET, even when its value is the same. An unchanged posting
 * therefore costs nothing here, and a changed one costs its changed columns and the indexes they belong to.
 */
export async function applyJobs(
  db: Db,
  blobs: BlobStore,
  runId: string,
  received: JobFacts[],
  now = nowSeconds(),
  options: { uploaded?: readonly string[] } = {},
): Promise<ApplyResult> {
  // The run and its source share one point read: this route runs on every job batch and was two round trips.
  const [current] = await db
    .select({
      status: runs.status,
      sourceId: runs.sourceId,
      company: sources.company,
      companySlug: sources.companySlug,
    })
    .from(runs)
    .leftJoin(sources, eq(sources.id, runs.sourceId))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!current) throw new IngestError(404, `Unknown run ${runId}`);
  // A job write belongs to a run that is still collecting: a reaped or finalized run takes none.
  if (current.status !== "running") throw new IngestError(409, "Run is not running");
  const { sourceId } = current;
  if (current.company == null || current.companySlug == null)
    throw new IngestError(404, `Unknown source ${sourceId}`);
  const source = { company: current.company, companySlug: current.companySlug };

  // The Worker path reaches here without the wire schema: fit each posting instead of failing the batch.
  const incoming: JobFacts[] = [];
  const invalid: ApplyResult["invalid"] = [];
  const bounded: ApplyResult["bounded"] = [];
  for (const job of received) {
    try {
      const fit = boundFacts(job);
      incoming.push(fit.facts);
      if (fit.notes.length) bounded.push({ postingId: job.postingId, notes: fit.notes });
    } catch (error) {
      invalid.push({
        postingId: String(job.postingId).slice(0, 100),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // One row per posting, the last one sent (what sequential upserts would leave behind).
  const latest = [...new Map(incoming.map((j) => [j.postingId, j])).values()];
  const hashes = [...new Set(latest.map((j) => j.jdHash))];
  if (hashes.length === 0) return { applied: 0, missingBlobs: [], invalid, bounded };
  // Retention keeps every referenced description in R2 (GC re-checks references, restores a raced
  // delete and repairs a missing referenced blob by clearing source_hash). So a hash referenced by
  // any row with source_hash != "" is present without an R2 HEAD, except while it is queued in
  // blob_gc: a queued hash may be an eligible GC target (or in-flight), so it is always checked.
  // A caller that reports what it uploaded (`uploaded` is present, possibly empty) is trusted for
  // those hashes; its other unreferenced hashes are missing without a HEAD (it uploads and re-sends).
  // Without `uploaded` (older clients), unreferenced hashes keep the R2 HEAD check as before.
  const uploaded = options.uploaded === undefined ? undefined : new Set(options.uploaded);
  // Both checks are index seeks on one JSON id list; one statement instead of two round trips.
  const states = await db.select({ kind: sql<string>`kind`, hash: sql<string>`hash` }).from(
    sql`(SELECT 'gc' AS kind, hash FROM blob_gc WHERE hash IN ${jsonIds(hashes)}
           UNION ALL
           SELECT 'ref' AS kind, hash FROM (SELECT DISTINCT jd_hash AS hash FROM jobs WHERE jd_hash IN ${jsonIds(hashes)} AND source_hash != '')) AS states`,
  );
  const queued = new Set<string>();
  const referenced = new Set<string>();
  for (const row of states) (row.kind === "gc" ? queued : referenced).add(row.hash);
  const present = new Set<string>();
  const safe = new Set<string>();
  const check: string[] = [];
  for (const hash of hashes) {
    if (!queued.has(hash) && (referenced.has(hash) || uploaded?.has(hash))) {
      present.add(hash);
      // Only a live row reference is durable protection from GC: an upload alone is not, because a
      // drain that selected an old queue row before the upload can still delete the new object and
      // drop that row after its re-check. Uploaded-only rows keep the post-batch re-check below.
      if (referenced.has(hash)) safe.add(hash);
    } else if (queued.has(hash) || uploaded === undefined) {
      check.push(hash);
    }
  }
  if (check.length > 0) {
    const found = await Promise.all(
      check.map(async (h) => ((await blobs.has(jdKey(h))) ? h : null)),
    );
    for (const h of found) if (h !== null) present.add(h);
  }
  const ready = latest.filter((j) => present.has(j.jdHash));
  const missingBlobs = hashes.filter((h) => !present.has(h));
  if (ready.length === 0) return { applied: 0, missingBlobs, invalid, bounded };

  // Only rows whose description is ready are read back for the column diff. A first pass whose
  // descriptions are all still missing therefore skips this read entirely.
  const stored = new Map(
    (
      await db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.sourceId, sourceId),
            sql`${jobs.postingId} IN ${jsonIds(ready.map((j) => j.postingId))}`,
          ),
        )
    ).map((r) => [r.postingId, r]),
  );
  const added = ready.filter((j) => !stored.has(j.postingId)).length;

  const upserts: BatchItem<"sqlite">[] = [];
  for (const j of ready) {
    const { postingId, facts, ...columns } = j;
    const values = {
      ...columns,
      sourceId,
      postingId,
      facts,
      company: source.company,
      companySlug: source.companySlug,
      sortAt: j.postedAt ?? now,
      firstSeenAt: now,
      updatedAt: now,
    };
    const target = [jobs.sourceId, jobs.postingId];
    const prior = stored.get(postingId);
    if (!prior) {
      // New, or inserted by a concurrent run since the read: the conflict path keeps the first seen time.
      const { firstSeenAt: _keep, ...update } = values;
      upserts.push(
        db
          .insert(jobs)
          .values(values)
          .onConflictDoUpdate({
            target,
            set: {
              ...update,
              sortAt: sql`coalesce(${j.postedAt}, ${jobs.firstSeenAt})`,
              absentRuns: 0,
              closedAt: null,
            },
          }),
      );
      continue;
    }
    const next: Record<string, unknown> = {
      ...columns,
      facts,
      company: source.company,
      companySlug: source.companySlug,
      sortAt: j.postedAt ?? prior.firstSeenAt,
      absentRuns: 0,
      closedAt: null,
    };
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(next)) {
      if (!same((prior as Record<string, unknown>)[key], value)) set[key] = value;
    }
    if (Object.keys(set).length === 0) continue;
    // Duplicate groups are rebuilt from rows written in the window: a changed dedupe key or a reopen moves
    // the row between groups, so it bumps updated_at. Other changes leave the grouping alone.
    if ("dedupeKey" in set || set.closedAt === null) set.updatedAt = now;
    upserts.push(db.insert(jobs).values(values).onConflictDoUpdate({ target, set }));
  }
  const counters = db
    .update(runs)
    .set({
      added: sql`${runs.added} + ${added}`,
      changed: sql`${runs.changed} + ${ready.length - added}`,
    })
    .where(eq(runs.id, runId));
  // Jobs are visible as soon as they land, even if the run never finalizes.
  const listed = db
    .update(sources)
    .set({
      lastListedAt: sql`coalesce(${sources.lastListedAt}, ${now})`,
      // Jobs changed, so the stored listing no longer describes the catalog until a run finishes cleanly.
      listingValidator: null,
    })
    .where(
      and(
        eq(sources.id, sourceId),
        // Skip the write when the listing is already recorded and no validator needs clearing: later
        // batches of one run repeat this statement, and a no-op UPDATE still costs a row write on D1.
        or(isNull(sources.lastListedAt), isNotNull(sources.listingValidator)),
      ),
    );
  // Discovery vocabulary: one row per seen company, one per observed title word. Both are tiny and read-only for
  // the public `/v1/companies` and `/v1/titles` endpoints. Only a batch that actually changes a job touches them,
  // so re-applying an identical listing still writes nothing but the run's counters; the company update is a
  // no-op when the stored name is unchanged, and existing title words conflict without a write.
  const discovery: BatchItem<"sqlite">[] = [];
  if (upserts.length > 0) {
    discovery.push(
      db
        .insert(companies)
        .values({ slug: source.companySlug, name: source.company, updatedAt: now })
        .onConflictDoUpdate({
          target: companies.slug,
          set: { name: source.company, updatedAt: now },
          setWhere: sql`${companies.name} != ${source.company}`,
        }),
    );
    const words = [...new Set(ready.flatMap((j) => tokenizeTitle(j.title)))].slice(0, 2000);
    if (words.length > 0)
      discovery.push(
        db
          .insert(titleTokens)
          .select(sql`SELECT value FROM json_each(${JSON.stringify(words)}) WHERE true`)
          .onConflictDoNothing(),
      );
  }
  await batch(db, [...upserts, ...discovery, counters, listed]);

  // Blob GC can delete a description between the existence check above and the batch above. Re-check the
  // blobs of rows this call wrote that GC could have been racing: new rows, reopened (closed) rows and
  // rows pointing at a new description. A row whose blob vanished gets a source hash no listing can match,
  // so the next diff re-sends it and the runner re-uploads the description; the hash is also reported now.
  const risky = [
    ...new Set(
      ready
        .filter((j) => {
          if (safe.has(j.jdHash)) return false;
          const prior = stored.get(j.postingId);
          return !prior || prior.closedAt !== null || prior.jdHash !== j.jdHash;
        })
        .map((j) => j.jdHash),
    ),
  ];
  const lost = (
    await Promise.all(risky.map(async (h) => ((await blobs.has(jdKey(h))) ? null : h)))
  ).filter((h): h is string => h !== null);
  if (lost.length > 0) {
    for (const part of chunks(lost, HASH_CHUNK))
      await db
        .update(jobs)
        .set({ sourceHash: "" })
        .where(and(eq(jobs.sourceId, sourceId), sql`${jobs.jdHash} IN ${jsonIds(part)}`));
    missingBlobs.push(...lost);
  }
  return { applied: ready.length, missingBlobs, invalid, bounded };
}
