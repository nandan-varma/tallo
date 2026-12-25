import { slug } from "@tallo/catalog";
import type { CreateRun, StartedRun } from "@tallo/contracts";
import { nextDueAt, SCHEDULE } from "@tallo/contracts";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db.ts";
import { batch, chunks, jsonIds, nowSeconds } from "../db.ts";
import { IngestError } from "../ingest-error.ts";
import { runs, sources } from "../schema.ts";
import { runOutcome, same } from "./internal.ts";

/**
 * A running run is live while its collector was heard from (start or heartbeat) within the lease and it started
 * less than `runMaxSeconds` ago. The busy check, the start race and the reaper all use this one rule.
 */
const live = (now: number, leaseSeconds: number = SCHEDULE.leaseSeconds): SQL =>
  sql`coalesce(${runs.heartbeatAt}, ${runs.startedAt}) > ${now - leaseSeconds} AND ${runs.startedAt} > ${now - SCHEDULE.runMaxSeconds}`;

/**
 * Renew a running run's lease. Throws 409 when the run is no longer running (reaped or finished): its collector
 * has lost the board and its finalize will be a no-op.
 */
export async function heartbeatRun(db: Db, runId: string, now = nowSeconds()): Promise<void> {
  const rows = await db
    .update(runs)
    .set({ heartbeatAt: now })
    .where(and(eq(runs.id, runId), sql`${runs.status} = 'running'`))
    .returning({ id: runs.id });
  if (rows.length === 0) throw new IngestError(409, `Run ${runId} is not running`);
}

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
        >`(SELECT id FROM ${runs} WHERE source_id = ${source.id} AND status = 'running' AND ${live(now)} LIMIT 1)`,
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
  statements.push(
    db.insert(runs).values({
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
      .where(and(eq(runs.sourceId, source.id), eq(runs.status, "running"), live(now)))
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
 * Runs still `running` that are no longer live. A literal status, not a bound one, so SQLite can use
 * `runs_running_idx`. `sources` limits it to those boards, and `leaseSeconds` replaces the lease: `0` is the
 * operator's way to release a board whose collector process was stopped, instead of waiting out the lease.
 */
export function staleRunsQuery(
  db: Db,
  now: number,
  { sources: boards, leaseSeconds }: { sources?: string[]; leaseSeconds?: number } = {},
) {
  return db
    .select({ id: runs.id, sourceId: runs.sourceId, startedAt: runs.startedAt })
    .from(runs)
    .where(
      and(
        sql`${runs.status} = 'running'`,
        sql`NOT (${live(now, leaseSeconds)})`,
        boards ? sql`${runs.sourceId} IN ${jsonIds(boards)}` : undefined,
      ),
    )
    .limit(1000);
}

/**
 * Marks runs still `running` past the lease as partial: the collector died before it could finalize.
 * It closes nothing (a partial run never proves a posting is gone). Normally the run counts as a failed run
 * for its board: `failure_count` grows and `next_due_at` follows the back-off, so a board whose
 * collector keeps dying is not re-claimed every lease. With `released` (the operator's abandon route: the
 * runner stopped the work, not the source) `failure_count` is left alone and `next_due_at` is now, so the
 * board is due again at once. Only the board's latest run updates its health (an older run reaped after a
 * newer one finished must not undo it). A board already dead keeps its dead interval and status. The 404
 * streak and status are left alone (a dead collector says nothing about whether the board exists). A late
 * finalize from the dead collector is then a no-op, because the run is no longer running.
 */
export async function reapStaleRuns(
  db: Db,
  now = nowSeconds(),
  options: { sources?: string[]; leaseSeconds?: number; released?: boolean } = {},
): Promise<number> {
  const released = options.released === true;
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
        const outcome = runOutcome({ listingComplete: false, boardNotFound: false }, b);
        const failures = released ? b.failureCount : b.failureCount + ids.length;
        const due = nextDueAt({
          tier: b.tier,
          outcome,
          finishedAt: now,
          failures,
          neverListed: b.lastListedAt == null,
        });
        statements.push(
          db
            .update(sources)
            .set({
              lastStatus: "partial",
              ...(released ? {} : { failureCount: failures }),
              // A released board is due again at once; a dead board keeps its dead interval.
              nextDueAt: released && outcome !== "dead" ? now : due,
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
