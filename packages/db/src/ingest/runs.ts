import { nextDueAt } from "@tallo/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db.ts";
import { batch, chunks, jsonIds, nowSeconds } from "../db.ts";
import { DEDUPE_WINDOW, regroupSource } from "../dedupe.ts";
import { runs, sources } from "../schema.ts";
import { live, runOutcome } from "./internal.ts";

/**
 * Renew the leases of every run one collector holds, in one statement. Answers the ids it did not renew: finished,
 * reaped, or lapsed and not yet reaped. A lapsed run is never renewed, because once it stopped being live another
 * collector may have started the board; renewing it would put two live runs on one board.
 */
export async function heartbeatRuns(
  db: Db,
  runIds: readonly string[],
  now = nowSeconds(),
): Promise<string[]> {
  const renewed = await db
    .update(runs)
    .set({ heartbeatAt: now })
    .where(
      and(sql`${runs.id} IN ${jsonIds([...runIds])}`, sql`${runs.status} = 'running'`, live(now)),
    )
    .returning({ id: runs.id });
  const held = new Set(renewed.map((r) => r.id));
  return runIds.filter((id) => !held.has(id));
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
    .select({
      id: runs.id,
      sourceId: runs.sourceId,
      startedAt: runs.startedAt,
      wrote: sql<number>`${runs.added} + ${runs.changed}`,
    })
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
 * finalize from the dead collector is then a no-op, because the run is no longer running. Rows a reaped run wrote
 * are regrouped here, since its finalize never will: at most REAP_REGROUP_BOARDS boards a call, so the work stays
 * bounded; the rest wait for the hourly incremental pass, which walks every updated row.
 */
const REAP_REGROUP_BOARDS = 10;

export async function reapStaleRuns(
  db: Db,
  now = nowSeconds(),
  options: { sources?: string[]; leaseSeconds?: number; released?: boolean } = {},
): Promise<number> {
  const released = options.released === true;
  const stale = await staleRunsQuery(db, now, options);
  const byBoard = new Map<
    string,
    { ids: string[]; newest: number; wroteSince: number | undefined }
  >();
  for (const r of stale) {
    const group = byBoard.get(r.sourceId) ?? { ids: [], newest: 0, wroteSince: undefined };
    group.ids.push(r.id);
    group.newest = Math.max(group.newest, r.startedAt);
    if (Number(r.wrote) > 0)
      group.wroteSince = Math.min(group.wroteSince ?? r.startedAt, r.startedAt);
    byBoard.set(r.sourceId, group);
  }
  let reaped = 0;
  const regroups: [sourceId: string, since: number][] = [];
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
    const flips: { statement: number; sourceId: string; since: number | undefined }[] = [];
    for (const sourceId of boards) {
      const group = byBoard.get(sourceId);
      if (!group) throw new Error(`Missing run group for source ${sourceId}`);
      const { ids } = group;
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
      flips.push({ statement: statements.length - 1, sourceId, since: group.wroteSince });
    }
    const results = (await batch(db, statements)) as { id: string }[][];
    for (const { statement, sourceId, since } of flips) {
      const flipped = results[statement]?.length ?? 0;
      reaped += flipped;
      // As finalize does, reach back at least DEDUPE_WINDOW: the collector's clock stamps startedAt.
      if (flipped > 0 && since !== undefined)
        regroups.push([sourceId, Math.min(since, now - DEDUPE_WINDOW)]);
    }
  }
  for (const [sourceId, since] of regroups.slice(0, REAP_REGROUP_BOARDS))
    await regroupSource(db, sourceId, now, since);
  return reaped;
}
