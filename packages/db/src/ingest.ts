import { boundFacts, slug } from "@tallo/catalog";
import type {
  ApplyResult,
  CreateRun,
  Finalize,
  FinalizeInput,
  FinalizeResult,
  JobFacts,
  RetireResult,
  StartedRun,
} from "@tallo/contracts";
import {
  CLOSE_AFTER_ABSENT_RUNS,
  DEAD_AFTER_NOT_FOUND_RUNS,
  nextDueAt,
  RETIRE_MAX_ROWS,
  RETIRE_MAX_SOURCES,
  type RunOutcome,
  SCHEDULE,
  STALE_HIDE_DAYS,
  titleTokens as tokenizeTitle,
} from "@tallo/contracts";
import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { BlobStore } from "./blobs.ts";
import { jdKey } from "./blobs.ts";
import type { Db } from "./db.ts";
import { batch, CHUNK, changedRows, chunks, jsonIds, nowSeconds } from "./db.ts";
import { DEDUPE_WINDOW, regroup, regroupSource } from "./dedupe.ts";
import { IngestError } from "./ingest-error.ts";
import { enqueueBlobGcStatements } from "./maintenance.ts";
import { runsInsert } from "./runs-columns.ts";
import { companies, jobs, runs, sources, titleTokens } from "./schema.ts";

const RUN_LEASE_SECONDS = 2 * 60 * 60;
/** Description hashes checked per purge lookup (one statement each). */
const HASH_CHUNK = 100;
/** Hashes per retirement reference lookup: larger is fewer D1 round trips, still a small SQL text. */
const RETIRE_HASH_CHUNK = 500;

/**
 * Admin: put boards back in the schedule after a wrong verdict (a board marked dead that answers now,
 * or one whose 404s came from a block). Clears the dead status, the 404 streak and the failure back-off,
 * and makes each board due now. Only board health and the due time change: no run, posting or closure does.
 * Returns the ids that exist.
 */
export async function reviveSources(db: Db, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .update(sources)
    .set({ status: "active", consecutiveFailures: 0, failureCount: 0, nextDueAt: 0 })
    .where(and(sql`${sources.id} IN ${jsonIds(ids)}`, sql`${sources.status} != 'retiring'`))
    .returning({ id: sources.id });
  return rows.map((r) => r.id);
}

/** Equal as stored. JSON columns compare by value, since they come back parsed. */
const same = (stored: unknown, next: unknown) =>
  stored === next ||
  (typeof next === "object" && next !== null && JSON.stringify(stored) === JSON.stringify(next));

interface StartProbe {
  validator: string | null;
  status: "active" | "dead" | "retiring";
  platform: string;
  key: string;
  company: string;
  companySlug: string;
  params: Record<string, string | number | boolean>;
  lastListedAt: number | null;
  lastCompleteRunAt: number | null;
  tier: "hot" | "normal" | "rare";
  consecutiveFailures: number;
  failureCount: number;
  existingId: string | null;
  busyId: string | null;
}

/** The fields startRun keeps in sync with the reviewed source config. */
function configOf(source: CreateRun["source"]) {
  return {
    platform: source.platform,
    key: source.key,
    company: source.company,
    companySlug: slug(source.company),
    params: source.params,
  };
}

/** One point read: idempotent replay, retiring source, live holder, and the source state finalize needs. */
async function probeStart(db: Db, input: CreateRun, now: number): Promise<StartProbe | undefined> {
  const { source } = input;
  const leaseCutoff = now - RUN_LEASE_SECONDS;
  return (
    await db
      .select({
        validator: sources.listingValidator,
        status: sources.status,
        platform: sources.platform,
        key: sources.key,
        company: sources.company,
        companySlug: sources.companySlug,
        params: sources.params,
        lastListedAt: sources.lastListedAt,
        lastCompleteRunAt: sources.lastCompleteRunAt,
        tier: sources.tier,
        consecutiveFailures: sources.consecutiveFailures,
        failureCount: sources.failureCount,
        existingId: sql<string | null>`(SELECT id FROM ${runs} WHERE id = ${input.runId} LIMIT 1)`,
        busyId: sql<
          string | null
        >`(SELECT id FROM ${runs} WHERE source_id = ${source.id} AND status = 'running' AND started_at > ${leaseCutoff} LIMIT 1)`,
      })
      .from(sources)
      .where(eq(sources.id, source.id))
      .limit(1)
  )[0];
}

/** Create the running run row (and write the source config only when it is new or changed). */
async function createRunningRun(
  db: Db,
  input: CreateRun,
  probe: StartProbe | undefined,
  now: number,
): Promise<void> {
  const { source } = input;
  const config = configOf(source);
  const statements: BatchItem<"sqlite">[] = [];
  if (!probe || !sameConfig(probe, source)) {
    const fields = { ...config, lastRunAt: now };
    statements.push(
      db
        .insert(sources)
        .values({ id: source.id, ...fields })
        .onConflictDoUpdate({ target: sources.id, set: fields }),
    );
  } else {
    // Config is unchanged: record the start without rewriting every config column.
    statements.push(db.update(sources).set({ lastRunAt: now }).where(eq(sources.id, source.id)));
  }
  // Insert-only view omits the legacy raw_key/raw_uploaded columns, relying on DB defaults while the
  // deployed API still reads them.
  statements.push(
    db.insert(runsInsert).values({
      id: input.runId,
      sourceId: source.id,
      runnerId: input.runnerId,
      collectorVersion: input.collectorVersion,
      startedAt: input.startedAt,
      status: "running",
    }),
  );
  await batch(db, statements);
  // Two starts can both pass the read above. The oldest insert (rowid order) keeps the source; a later one backs out.
  const holder = (
    await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.sourceId, source.id),
          eq(runs.status, "running"),
          sql`${runs.startedAt} > ${now - RUN_LEASE_SECONDS}`,
        ),
      )
      .orderBy(sql`rowid`)
      .limit(1)
  )[0];
  if (holder && holder.id !== input.runId) {
    await db.delete(runs).where(eq(runs.id, input.runId));
    throw new IngestError(409, `Source ${source.id} is already running (${holder.id})`);
  }
}

const sameConfig = (probe: StartProbe, source: CreateRun["source"]): boolean => {
  const next = configOf(source);
  return (
    probe.platform === next.platform &&
    probe.key === next.key &&
    probe.company === next.company &&
    probe.companySlug === next.companySlug &&
    same(probe.params, next.params)
  );
};

/** Idempotent on runId. One running run per source at a time (a stale one is superseded). */
export async function startRun(db: Db, input: CreateRun, now = nowSeconds()): Promise<StartedRun> {
  const { source } = input;
  const probe = await probeStart(db, input, now);
  if (!probe) {
    const existing = (
      await db.select({ id: runs.id }).from(runs).where(eq(runs.id, input.runId)).limit(1)
    )[0];
    if (existing) return { validator: null };
  } else if (probe.existingId) {
    return { validator: probe.validator ?? null };
  }
  if (probe?.status === "retiring") throw new IngestError(409, `Source ${source.id} is retiring`);
  if (probe?.busyId)
    throw new IngestError(409, `Source ${source.id} is already running (${probe.busyId})`);
  await createRunningRun(db, input, probe, now);
  return { validator: probe?.validator ?? null };
}

/**
 * Which listed postings are new or changed. Pure read: nothing is written. The hash lookup is scoped to the
 * listed ids (through the unique (source_id, posting_id) index), so closed rows a board still carries are not
 * read on every run, and the run lookup shares the same statement batch (one round trip for a typical board).
 */
export async function diff(
  db: Db,
  runId: string,
  postings: { id: string; hash: string }[],
): Promise<string[]> {
  const parts = postings.length > 0 ? chunks(postings, CHUNK) : [[]];
  const results = (await batch(
    db,
    parts.map((part) =>
      db
        .select({ postingId: jobs.postingId, hash: jobs.sourceHash })
        .from(runs)
        .leftJoin(
          jobs,
          and(
            eq(jobs.sourceId, runs.sourceId),
            sql`${jobs.postingId} IN ${jsonIds(part.map((p) => p.id))}`,
          ),
        )
        .where(eq(runs.id, runId)),
    ),
  )) as ({ postingId: string | null; hash: string | null }[] | undefined)[];
  if (!results[0]?.length) throw new IngestError(404, `Unknown run ${runId}`);
  const known = new Map<string, string>();
  for (const rows of results)
    for (const row of rows ?? [])
      if (row.postingId !== null && row.hash !== null) known.set(row.postingId, row.hash);
  return postings.filter((p) => known.get(p.id) !== p.hash).map((p) => p.id);
}

/**
 * `diff` and, when no posting changed, `finalize` in the same call (one round trip for an unchanged
 * board). The finalize is the ordinary one, idempotent on runId; a changed board only gets its diff.
 */
export async function diffOrFinish(
  db: Db,
  runId: string,
  postings: { id: string; hash: string }[],
  finish: Omit<FinalizeInput, "seenIds">,
  now = nowSeconds(),
): Promise<{ changed: string[]; finalized?: FinalizeResult }> {
  const changed = await diff(db, runId, postings);
  if (changed.length > 0) return { changed };
  const finalized = await finalize(
    db,
    runId,
    { ...finish, seenIds: postings.map((p) => p.id) },
    now,
  );
  return { changed, finalized };
}

/** Diff against a source's stored rows for the second-call sync path. */
async function diffForSource(
  db: Db,
  sourceId: string,
  postings: { id: string; hash: string }[],
): Promise<string[]> {
  if (postings.length === 0) return [];
  const parts = chunks(postings, CHUNK);
  const results = (await batch(
    db,
    parts.map((part) =>
      db
        .select({ postingId: jobs.postingId, hash: jobs.sourceHash })
        .from(jobs)
        .where(
          and(
            eq(jobs.sourceId, sourceId),
            sql`${jobs.postingId} IN ${jsonIds(part.map((p) => p.id))}`,
          ),
        ),
    ),
  )) as ({ postingId: string; hash: string }[] | undefined)[];
  const known = new Map<string, string>();
  for (const rows of results) for (const row of rows ?? []) known.set(row.postingId, row.hash);
  return postings.filter((p) => known.get(p.id) !== p.hash).map((p) => p.id);
}

export interface SyncRunInput {
  finish: Omit<FinalizeInput, "seenIds">;
  /** The listed postings for a full listing; absent for a 304 or a failed listing. */
  postings?: { id: string; hash: string }[];
}

/**
 * Second call for a started run: diff the listing and, when nothing changed (or when there is no
 * listing to diff: a 304 or a failed listing), finalize as well. The running run row was created by
 * `startRun` before listing, so the busy/lease/reaper lock and the finalize `stillRunning` guard stay
 * intact. A changed board answers its changed ids for `applyJobs` and a later `finalize`.
 */
export async function syncRun(
  db: Db,
  runId: string,
  input: SyncRunInput,
  now = nowSeconds(),
): Promise<{ changed: string[]; finalized?: FinalizeResult }> {
  const state = await readRunForFinish(db, runId);
  if (state.status !== "running") {
    return { changed: [], finalized: finishedResult(state.status, state) };
  }
  const changed = input.postings ? await diffForSource(db, state.sourceId, input.postings) : [];
  if (changed.length > 0) return { changed };
  const seenIds = input.postings ? input.postings.map((p) => p.id) : [];
  const finalized = await finishCore(db, {
    runId,
    sourceId: state.sourceId,
    added: state.added,
    changed: state.changed,
    before: state.before,
    claimed: input.finish,
    seenIds,
    now,
  });
  return { changed: [], finalized };
}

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

interface SourceBefore {
  lastListedAt: number | null;
  lastCompleteRunAt: number | null;
  status: string;
  tier: "hot" | "normal" | "rare";
  consecutiveFailures: number;
  failureCount: number;
  listingValidator: string | null;
}

interface FinishArgs {
  runId: string;
  sourceId: string;
  added: number;
  changed: number;
  before: SourceBefore | undefined;
  claimed: Omit<FinalizeInput, "seenIds">;
  seenIds: string[];
  now: number;
}

/**
 * Shared closure, health, scheduling and regroup logic for an existing running run. Rule 2: only a
 * complete, proven non-empty (or authoritative empty) listing closes or ages jobs; a 304 never does.
 */
async function finishCore(db: Db, args: FinishArgs): Promise<FinalizeResult> {
  const { runId, sourceId, added, changed, before, claimed, seenIds, now } = args;
  let fin: Finalize = { boardNotFound: false, notModified: false, ...claimed, seenIds };
  // A 304 vouches for the stored listing only. Without a matching stored validator it proves nothing:
  // the run becomes a failed one (never complete, never closing).
  if (fin.notModified && (!before?.listingValidator || before.listingValidator !== fin.validator)) {
    fin = {
      ...fin,
      notModified: false,
      listingComplete: false,
      detailsComplete: false,
      seenIds: [],
      validator: null,
      issues: [
        ...fin.issues,
        { code: "http" as const, message: "Listing answered 304 without a stored validator" },
      ].slice(0, 50),
    };
  }
  const wasStale = (before?.lastListedAt ?? 0) < now - STALE_HIDE_DAYS * 86400;
  // A complete listing with no postings that the platform does not vouch for (and that is not a 304) proves
  // neither that the board is alive nor that it is empty: a retired board can answer exactly that way. It
  // is treated as a failed run for health, freshness and back-off, and it still closes nothing.
  const unproven =
    fin.listingComplete &&
    !fin.notModified &&
    fin.seenIds.length === 0 &&
    !fin.emptyIsAuthoritative;
  const listingOk = fin.listingComplete && !unproven;
  const status = listingOk ? "complete" : "partial";
  // A progressing budget partial is a continuation, not a failed run: it does not grow the failure streak
  // and is due again at once, but only while the board is still inside the continue window.
  let progressed = false;
  if (fin.progressed === true && !listingOk && before?.status !== "dead") {
    let since = before?.lastCompleteRunAt ?? null;
    if (since === null) {
      // Runs are pruned after 30 days; a continuously running board always has a run within that window
      // (including the running row created at start), so pruning cannot make it look new. After a gap longer
      // than 30 days with no runs, the window restarts.
      const [first] = await db
        .select({ startedAt: sql<number | null>`min(${runs.startedAt})` })
        .from(runs)
        .where(eq(runs.sourceId, sourceId));
      since = first?.startedAt ?? null;
    }
    progressed = since !== null && now - since < SCHEDULE.continueWindow;
  }
  // A listing that returned (proven complete, or any postings seen) counts for freshness; a failed one does not.
  const listed = listingOk || fin.seenIds.length > 0 || progressed;
  const recovered = listed && wasStale;
  // A 304 lists nothing, so it can never age out or reopen a job: it only confirms the last listing.
  const closureApplied =
    !fin.notModified && fin.listingComplete && (fin.seenIds.length > 0 || fin.emptyIsAuthoritative);
  // Jobs on their first absence need another full listing to be closed, so the board cannot be skipped yet.
  let pendingAbsence = false;
  let closed = 0;
  let reopened = 0;
  const statements: BatchItem<"sqlite">[] = [];
  // Every write is guarded by "this run is still running" and closure transitions by the row state read
  // above, so a reaped or concurrent finalize cannot double-count or overwrite the run.
  const stillRunning = sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${runId} AND ${runs.status} = 'running')`;
  let regroupKeys: string[] | undefined;

  if (closureApplied) {
    const seen = new Set(fin.seenIds);
    const open = await db
      .select({
        id: jobs.id,
        postingId: jobs.postingId,
        absentRuns: jobs.absentRuns,
        closedAt: jobs.closedAt,
        dedupeKey: jobs.dedupeKey,
        updatedAt: jobs.updatedAt,
      })
      .from(jobs)
      .where(eq(jobs.sourceId, sourceId));
    const back = open.filter(
      (j) => seen.has(j.postingId) && (j.absentRuns > 0 || j.closedAt !== null),
    );
    const reopening = back.filter((j) => j.closedAt !== null);
    const recovering = back.filter((j) => j.closedAt === null);
    const gone = open.filter((j) => !seen.has(j.postingId) && j.closedAt === null);
    const closing = gone.filter((j) => j.absentRuns + 1 >= CLOSE_AFTER_ABSENT_RUNS);
    const absent = gone.filter((j) => j.absentRuns + 1 < CLOSE_AFTER_ABSENT_RUNS);
    reopened = reopening.length;
    closed = closing.length;
    pendingAbsence = absent.length > 0;
    const regrouped = new Set([...closing, ...reopening].map((j) => j.id));
    const reopenedIds = new Set(reopening.map((j) => j.id));
    regroupKeys = [
      ...new Set(
        open.flatMap((j) => {
          if (j.dedupeKey === null) return [];
          if (recovered) return j.closedAt === null || reopenedIds.has(j.id) ? [j.dedupeKey] : [];
          return j.updatedAt >= now - DEDUPE_WINDOW || regrouped.has(j.id) ? [j.dedupeKey] : [];
        }),
      ),
    ];
    // Only rows that change group (closing, reopening) bump updated_at, which is what the regroup reads.
    // The other rows get the counter alone: a first absence or a recovery does not change any group.
    // Each transition is guarded by the state read above, so overlap cannot count one absence twice.
    for (const ids of chunks(
      reopening.map((j) => j.id),
      CHUNK,
    )) {
      statements.push(
        db
          .update(jobs)
          .set({ absentRuns: 0, closedAt: null, updatedAt: now })
          .where(and(sql`${jobs.id} IN ${jsonIds(ids)}`, isNotNull(jobs.closedAt), stillRunning)),
      );
    }
    for (const ids of chunks(
      recovering.map((j) => j.id),
      CHUNK,
    )) {
      statements.push(
        db
          .update(jobs)
          .set({ absentRuns: 0 })
          .where(
            and(
              sql`${jobs.id} IN ${jsonIds(ids)}`,
              isNull(jobs.closedAt),
              sql`${jobs.absentRuns} > 0`,
              stillRunning,
            ),
          ),
      );
    }
    const closingByCount = new Map<number, number[]>();
    for (const job of closing) {
      const ids = closingByCount.get(job.absentRuns) ?? [];
      ids.push(job.id);
      closingByCount.set(job.absentRuns, ids);
    }
    for (const [prior, ids] of closingByCount) {
      for (const part of chunks(ids, CHUNK)) {
        statements.push(
          db
            .update(jobs)
            .set({
              absentRuns: sql`${jobs.absentRuns} + 1`,
              closedAt: sql`CASE WHEN ${jobs.absentRuns} + 1 >= ${CLOSE_AFTER_ABSENT_RUNS} THEN ${now} END`,
              // A closing canonical hands its group over: bump updated_at so the rebuild sees it.
              updatedAt: now,
            })
            .where(
              and(sql`${jobs.id} IN ${jsonIds(part)}`, eq(jobs.absentRuns, prior), stillRunning),
            ),
        );
      }
    }
    for (const ids of chunks(
      absent.map((j) => j.id),
      CHUNK,
    )) {
      statements.push(
        db
          .update(jobs)
          .set({ absentRuns: sql`${jobs.absentRuns} + 1` })
          .where(and(sql`${jobs.id} IN ${jsonIds(ids)}`, eq(jobs.absentRuns, 0), stillRunning)),
      );
    }
  }
  // Board health. Only a successful listing resets the not-found streak and revives a dead board.
  // A board-not-found run adds to the streak. Any other failure says nothing about whether the
  // board exists, so it leaves the streak as it is: a timeout between two 404s must not hide them.
  const health = listingOk
    ? { consecutiveFailures: 0, status: "active" as const, lastCompleteRunAt: now }
    : fin.boardNotFound
      ? {
          consecutiveFailures: sql`${sources.consecutiveFailures} + 1`,
          status: sql`CASE WHEN ${sources.consecutiveFailures} + 1 >= ${DEAD_AFTER_NOT_FOUND_RUNS} THEN 'dead' ELSE ${sources.status} END`,
        }
      : {};
  const validatorField = fin.notModified
    ? {}
    : {
        listingValidator:
          closureApplied && fin.detailsComplete && !pendingAbsence ? (fin.validator ?? null) : null,
      };
  const due = progressed
    ? fin.finishedAt
    : nextDueAt({
        tier: before?.tier ?? "normal",
        outcome: runOutcome({ ...fin, listingComplete: listingOk }, before),
        finishedAt: fin.finishedAt,
        failures: listingOk ? 0 : (before?.failureCount ?? 0) + 1,
        neverListed: before?.lastListedAt == null,
      });

  const sourceStatement = db
    .update(sources)
    .set({
      lastStatus: status,
      ...health,
      // Any run that did not list completely is a failed run, except a progressing budget partial;
      // a complete one resets the back-off.
      failureCount: listingOk
        ? 0
        : progressed
          ? (before?.failureCount ?? 0)
          : sql`${sources.failureCount} + 1`,
      ...validatorField,
      ...(listed ? { lastListedAt: now } : {}),
      nextDueAt: due,
    })
    .where(and(eq(sources.id, sourceId), sql`${sources.status} != 'retiring'`, stillRunning));

  const seenValue = fin.notModified ? null : fin.seenIds.length;
  const closedValue = closureApplied ? closed : null;
  const reopenedValue = closureApplied ? reopened : null;
  const runStatement = db
    .update(runs)
    .set({
      status,
      finishedAt: fin.finishedAt,
      requests: fin.requests,
      seen: seenValue,
      closed: closedValue,
      reopened: reopenedValue,
      issues: fin.issues,
    })
    .where(and(eq(runs.id, runId), stillRunning));
  const results = (await batch(db, [...statements, sourceStatement, runStatement])) as unknown[];
  // A reaper (or another finalize) can move the run off running between the read above and this batch. The
  // guarded job/source/run statements then update nothing; report the no-op and leave the stored run alone.
  if (changedRows(results.at(-1), "run finalize") === 0) {
    const after = await readRunForFinish(db, runId);
    return finishedResult(after.status, after);
  }
  // A listing that brings a stale source back changes every group its rows belong to, not only the
  // rows written in this run, so all of the source's keys are regrouped. Otherwise only a run that
  // wrote something a group depends on (rows added or changed, closures, reopens) needs a regroup.
  const grouped = added + changed + closed + reopened > 0;
  if (recovered || grouped) {
    if (regroupKeys !== undefined) await regroup(db, regroupKeys, now - STALE_HIDE_DAYS * 86400);
    else await regroupSource(db, sourceId, now, recovered);
  }
  return {
    status,
    closureApplied,
    closed,
    reopened,
    applied: true,
    ...(fin.progressed === true ? { progressed } : {}),
  };
}

interface RunFinishState {
  status: "running" | "complete" | "partial";
  sourceId: string;
  added: number;
  changed: number;
  closed: number | null;
  reopened: number | null;
  before: SourceBefore | undefined;
}

async function readRunForFinish(db: Db, runId: string): Promise<RunFinishState> {
  // The run and its source are read together before the batch advances last_listed_at: a stale source that
  // lists again un-hides its rows. One point read instead of two, on every board finalize.
  const [current] = await db
    .select({
      status: runs.status,
      sourceId: runs.sourceId,
      added: runs.added,
      changed: runs.changed,
      closed: runs.closed,
      reopened: runs.reopened,
      lastListedAt: sources.lastListedAt,
      lastCompleteRunAt: sources.lastCompleteRunAt,
      sourceStatus: sources.status,
      tier: sources.tier,
      consecutiveFailures: sources.consecutiveFailures,
      failureCount: sources.failureCount,
      listingValidator: sources.listingValidator,
    })
    .from(runs)
    .leftJoin(sources, eq(sources.id, runs.sourceId))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!current) throw new IngestError(404, `Unknown run ${runId}`);
  return {
    status: current.status,
    sourceId: current.sourceId,
    added: current.added,
    changed: current.changed,
    closed: current.closed,
    reopened: current.reopened,
    before:
      current.sourceStatus === null
        ? undefined
        : {
            lastListedAt: current.lastListedAt,
            lastCompleteRunAt: current.lastCompleteRunAt,
            status: current.sourceStatus,
            tier: current.tier!,
            consecutiveFailures: current.consecutiveFailures!,
            failureCount: current.failureCount!,
            listingValidator: current.listingValidator,
          },
  };
}

function finishedResult(
  status: "running" | "complete" | "partial",
  state: Pick<RunFinishState, "closed" | "reopened">,
): FinalizeResult {
  return {
    status: status === "complete" ? "complete" : "partial",
    closureApplied: state.closed !== null,
    closed: state.closed ?? 0,
    reopened: state.reopened ?? 0,
    applied: false,
  };
}

/**
 * Closes the run. Only a complete, non-empty (or authoritatively empty) listing may age out
 * jobs: a failed or partial run never proves anything disappeared.
 */
export async function finalize(
  db: Db,
  runId: string,
  claimed: FinalizeInput,
  now = nowSeconds(),
): Promise<FinalizeResult> {
  const state = await readRunForFinish(db, runId);
  if (state.status !== "running") return finishedResult(state.status, state);
  const { seenIds, ...claimedRest } = claimed;
  return finishCore(db, {
    runId,
    sourceId: state.sourceId,
    added: state.added,
    changed: state.changed,
    before: state.before,
    claimed: claimedRest,
    seenIds,
    now,
  });
}

/**
 * How the run ends for scheduling. A 404 streak that reaches the dead threshold (or a board already
 * dead and still failing) is `dead`; any other failure is `partial`.
 */
function runOutcome(
  fin: Pick<Finalize, "listingComplete" | "boardNotFound">,
  before: { status: string; consecutiveFailures: number } | undefined,
): RunOutcome {
  if (fin.listingComplete) return "complete";
  const dead =
    before?.status === "dead" ||
    (fin.boardNotFound && (before?.consecutiveFailures ?? 0) + 1 >= DEAD_AFTER_NOT_FOUND_RUNS);
  return dead ? "dead" : "partial";
}

/**
 * Runs still `running` past the lease. A literal status, not a bound one, so SQLite can use `runs_running_idx`.
 * `sources` limits it to those boards, and `leaseSeconds` replaces the lease: the operator's way to release a board
 * whose collector process was stopped, instead of waiting out the lease.
 */
export function staleRunsQuery(
  db: Db,
  now: number,
  {
    sources: boards,
    leaseSeconds = RUN_LEASE_SECONDS,
  }: { sources?: string[]; leaseSeconds?: number } = {},
) {
  return db
    .select({ id: runs.id, sourceId: runs.sourceId, startedAt: runs.startedAt })
    .from(runs)
    .where(
      and(
        sql`${runs.status} = 'running'`,
        lt(runs.startedAt, now - leaseSeconds),
        boards ? sql`${runs.sourceId} IN ${jsonIds(boards)}` : undefined,
      ),
    )
    .limit(1000);
}

/**
 * Marks runs still `running` past the lease as partial: the collector died before it could finalize.
 * It closes nothing (a partial run never proves a posting is gone). The run counts as a failed run
 * for its board: `failure_count` grows and `next_due_at` follows the back-off, so a board whose
 * collector keeps dying is not re-claimed every lease. Only the board's latest run updates its
 * health (an older run reaped after a newer one finished must not undo it). A board already dead
 * keeps its dead interval. The 404 streak and status are left alone (a dead collector says nothing
 * about whether the board exists). A late finalize from the dead
 * collector is then a no-op, because the run is no longer running.
 */
export async function reapStaleRuns(
  db: Db,
  now = nowSeconds(),
  options: { sources?: string[]; leaseSeconds?: number } = {},
): Promise<number> {
  const stale = await staleRunsQuery(db, now, options);
  const byBoard = new Map<string, { ids: string[]; newest: number }>();
  for (const r of stale) {
    const group = byBoard.get(r.sourceId) ?? { ids: [], newest: 0 };
    group.ids.push(r.id);
    group.newest = Math.max(group.newest, r.startedAt);
    byBoard.set(r.sourceId, group);
  }
  let reaped = 0;
  for (const boards of chunks([...byBoard.keys()], 50)) {
    // Boards with a newer run than any run reaped here keep the health that run wrote.
    const latest = await db
      .select({ sourceId: runs.sourceId, startedAt: sql<number>`max(${runs.startedAt})` })
      .from(runs)
      .where(sql`${runs.sourceId} IN ${jsonIds(boards)}`)
      .groupBy(runs.sourceId);
    const current = new Set(
      latest
        .filter((l) => l.startedAt <= (byBoard.get(l.sourceId)?.newest ?? 0))
        .map((l) => l.sourceId),
    );
    const health = new Map(
      (
        await db
          .select({
            id: sources.id,
            tier: sources.tier,
            failureCount: sources.failureCount,
            lastListedAt: sources.lastListedAt,
            status: sources.status,
            consecutiveFailures: sources.consecutiveFailures,
          })
          .from(sources)
          .where(sql`${sources.id} IN ${jsonIds(boards)}`)
      ).map((b) => [b.id, b]),
    );
    // Per board, the run flip and the health write are one batch, so a crash cannot leave a reaped run
    // without its failure. Both carry the same guard: every run read as stale is still running. A finalize
    // that lands in between makes the guard false for that board; nothing is written for it and the runs
    // still running are picked up by the next pass. The guard is what keeps a failure from being counted
    // for a run this reap did not flip.
    const statements: BatchItem<"sqlite">[] = [];
    const flips: number[] = [];
    for (const sourceId of boards) {
      const { ids } = byBoard.get(sourceId)!;
      const untouched = sql`(SELECT count(*) FROM ${runs} WHERE ${runs.sourceId} = ${sourceId} AND ${runs.status} = 'running' AND ${runs.id} IN ${jsonIds(ids)}) = ${ids.length}`;
      const b = health.get(sourceId);
      if (b && current.has(sourceId)) {
        const failures = b.failureCount + ids.length;
        statements.push(
          db
            .update(sources)
            .set({
              lastStatus: "partial",
              failureCount: failures,
              nextDueAt: nextDueAt({
                tier: b.tier,
                outcome: runOutcome({ listingComplete: false, boardNotFound: false }, b),
                finishedAt: now,
                failures,
                neverListed: b.lastListedAt == null,
              }),
            })
            .where(and(eq(sources.id, sourceId), untouched)),
        );
      }
      statements.push(
        db
          .update(runs)
          .set({
            status: "partial",
            finishedAt: now,
            issues: [{ code: "stopped", message: "Collector process stopped before finalize" }],
          })
          .where(and(eq(runs.status, "running"), sql`${runs.id} IN ${jsonIds(ids)}`, untouched))
          .returning({ id: runs.id }),
      );
      flips.push(statements.length - 1);
    }
    const results = (await batch(db, statements)) as { id: string }[][];
    for (const i of flips) reaped += results[i]?.length ?? 0;
  }
  return reaped;
}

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
