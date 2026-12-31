import { slug } from "@tallo/catalog";
import type { CreateRun, SyncResult, SyncRun, Tier } from "@tallo/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db.ts";
import { batch, CHUNK, chunks, jsonIds, nowSeconds } from "../db.ts";
import { IngestError } from "../ingest-error.ts";
import { jobs, runs, sources } from "../schema.ts";
import { finishCore, finishedResult, readRunForFinish, type SourceBefore } from "./finish.ts";
import { live, same } from "./internal.ts";

/** One point read before a run starts: replay, retiring source, live holder, and the board state finishing needs. */
interface Probe {
  validator: string | null;
  mapVersion: string | null;
  status: "active" | "dead" | "retiring";
  platform: string;
  key: string;
  company: string;
  companySlug: string;
  params: Record<string, string | number | boolean>;
  lastListedAt: number | null;
  lastCompleteRunAt: number | null;
  tier: Tier;
  consecutiveFailures: number;
  failureCount: number;
  existingId: string | null;
  busyId: string | null;
}

/** The fields a run start keeps in sync with the reviewed source config. */
function configOf(source: CreateRun["source"]) {
  return {
    platform: source.platform,
    key: source.key,
    company: source.company,
    companySlug: slug(source.company),
    params: source.params,
  };
}

const sameConfig = (probe: Probe, source: CreateRun["source"]): boolean => {
  const next = configOf(source);
  return (
    probe.platform === next.platform &&
    probe.key === next.key &&
    probe.company === next.company &&
    probe.companySlug === next.companySlug &&
    same(probe.params, next.params)
  );
};

async function probe(db: Db, run: CreateRun, now: number): Promise<Probe | undefined> {
  const [row] = await db
    .select({
      validator: sources.listingValidator,
      mapVersion: sources.mapVersion,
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
      existingId: sql<string | null>`(SELECT id FROM ${runs} WHERE id = ${run.runId} LIMIT 1)`,
      busyId: sql<
        string | null
      >`(SELECT id FROM ${runs} WHERE source_id = ${run.source.id} AND status = 'running' AND ${live(now)} LIMIT 1)`,
    })
    .from(sources)
    .where(eq(sources.id, run.source.id))
    .limit(1);
  return row;
}

const beforeOf = (p: Probe | undefined): SourceBefore | undefined =>
  p && {
    lastListedAt: p.lastListedAt,
    lastCompleteRunAt: p.lastCompleteRunAt,
    status: p.status,
    tier: p.tier,
    consecutiveFailures: p.consecutiveFailures,
    failureCount: p.failureCount,
    listingValidator: p.validator,
    mapVersion: p.mapVersion,
  };

/** The source config write, only when the board is new or its reviewed config changed. */
function configStatements(db: Db, run: CreateRun, p: Probe | undefined): BatchItem<"sqlite">[] {
  if (p && sameConfig(p, run.source)) return [];
  const fields = configOf(run.source);
  return [
    db
      .insert(sources)
      .values({ id: run.source.id, ...fields })
      .onConflictDoUpdate({ target: sources.id, set: fields }),
  ];
}

/**
 * The checks before any write: a replayed runId answers what it did the first time; a retiring board or one a
 * live run holds is refused with 409. Returns the answer for a replay, undefined when the run may start.
 */
async function admit(
  db: Db,
  run: CreateRun,
  p: Probe | undefined,
  postings: SyncRun["postings"],
  mapVersion?: string | null,
): Promise<SyncResult | undefined> {
  const replay =
    p?.existingId ??
    (p
      ? null
      : ((await db.select({ id: runs.id }).from(runs).where(eq(runs.id, run.runId)).limit(1))[0]
          ?.id ?? null));
  if (replay) {
    const state = await readRunForFinish(db, run.runId);
    if (state.status !== "running") return { changed: [], finalized: finishedResult(state) };
    return { changed: await changedOf(db, state.sourceId, postings, p, mapVersion) };
  }
  if (p?.status === "retiring") throw new IngestError(409, `Source ${run.source.id} is retiring`);
  if (p?.busyId)
    throw new IngestError(409, `Source ${run.source.id} is already running (${p.busyId})`);
  return undefined;
}

/**
 * Which listed postings are new or changed. Pure read, scoped to the listed ids through the unique
 * (source_id, posting_id) index, so closed rows a board still carries are not read on every run. A closed posting
 * listed again is re-mapped: it may have missed a version bump while it was closed.
 */
async function changedPostings(
  db: Db,
  sourceId: string,
  postings: NonNullable<SyncRun["postings"]>,
): Promise<string[]> {
  if (postings.length === 0) return [];
  const results = (await batch(
    db,
    chunks(postings, CHUNK).map((part) =>
      db
        .select({ postingId: jobs.postingId, hash: jobs.sourceHash, closedAt: jobs.closedAt })
        .from(jobs)
        .where(
          and(
            eq(jobs.sourceId, sourceId),
            sql`${jobs.postingId} IN ${jsonIds(part.map((x) => x.id))}`,
          ),
        ),
    ),
  )) as ({ postingId: string; hash: string; closedAt: number | null }[] | undefined)[];
  const known = new Map<string, string>();
  for (const rows of results)
    for (const row of rows ?? []) if (row.closedAt === null) known.set(row.postingId, row.hash);
  return postings.filter((x) => known.get(x.id) !== x.hash).map((x) => x.id);
}

/**
 * The listed postings to fetch and apply: those new or changed, or all of them when the board was not last mapped
 * with these versions (a version bump re-maps once; apply then writes only the rows whose content changed). Collectors
 * that send no versions are diffed by hash alone.
 */
async function changedOf(
  db: Db,
  sourceId: string,
  postings: SyncRun["postings"],
  p: Probe | undefined,
  mapVersion: string | null | undefined,
): Promise<string[]> {
  if (!postings) return [];
  if (mapVersion && p && p.mapVersion !== mapVersion) return postings.map((x) => x.id);
  return changedPostings(db, sourceId, postings);
}

/**
 * Open a running run: the board's lock while its changed postings are fetched. The lease starts now, not at
 * `startedAt`, because the listing before it may have taken longer than the lease.
 */
async function openRun(db: Db, run: CreateRun, p: Probe | undefined, now: number): Promise<void> {
  await batch(db, [
    ...configStatements(db, run, p),
    db.update(sources).set({ lastRunAt: now }).where(eq(sources.id, run.source.id)),
    db.insert(runs).values({
      id: run.runId,
      sourceId: run.source.id,
      runnerId: run.runnerId,
      collectorVersion: run.collectorVersion,
      startedAt: run.startedAt,
      heartbeatAt: now,
      status: "running",
    }),
  ]);
  // Two starts can both pass the probe. The oldest insert (rowid order) keeps the board; a later one backs out.
  const [holder] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.sourceId, run.source.id), eq(runs.status, "running"), live(now)))
    .orderBy(sql`rowid`)
    .limit(1);
  if (holder && holder.id !== run.runId) {
    await db.delete(runs).where(eq(runs.id, run.runId));
    throw new IngestError(409, `Source ${run.source.id} is already running (${holder.id})`);
  }
}

/**
 * Open a running run without a listing to diff, as `syncRun` does for a changed board. Collectors always start through
 * `syncRun`; this is the test fixture for a run in its details phase (exported from `testing.ts`). Idempotent on
 * runId; 409 while another live run holds the board or the board is retiring.
 */
export async function startRun(db: Db, run: CreateRun, now = nowSeconds()): Promise<void> {
  const p = await probe(db, run, now);
  if (await admit(db, run, p, undefined)) return;
  await openRun(db, run, p, now);
}

/**
 * Start a run after its board was listed: the one call a collector makes for an unchanged board. It diffs the
 * listing; when nothing changed (or there is nothing to diff: a 304 or a failed listing) the run is recorded already
 * finished in one batch, guarded so a concurrent start or a replay writes nothing. A changed board opens a running
 * run and answers its changed ids. Idempotent on runId.
 */
export async function syncRun(db: Db, input: SyncRun, now = nowSeconds()): Promise<SyncResult> {
  const { run, finish, postings } = input;
  const p = await probe(db, run, now);
  const replayed = await admit(db, run, p, postings, finish.mapVersion);
  if (replayed) return replayed;
  const changed = await changedOf(db, run.source.id, postings, p, finish.mapVersion);
  if (changed.length > 0) {
    await openRun(db, run, p, now);
    return { changed };
  }
  const finalized = await finishCore(db, {
    runId: run.runId,
    sourceId: run.source.id,
    startedAt: run.startedAt,
    added: 0,
    changed: 0,
    before: beforeOf(p),
    claimed: finish,
    seenIds: postings ? postings.map((x) => x.id) : [],
    now,
    record: { run, config: configStatements(db, run, p) },
  });
  return { changed: [], finalized };
}
