import type { CreateRun, Finalize, FinalizeInput, FinalizeResult, Tier } from "@tallo/contracts";
import {
  CLOSE_AFTER_ABSENT_RUNS,
  DEAD_AFTER_NOT_FOUND_RUNS,
  nextDueAt,
  SCHEDULE,
  STALE_HIDE_DAYS,
} from "@tallo/contracts";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "../db.ts";
import { batch, CHUNK, changedRows, chunks, jsonIds, nowSeconds } from "../db.ts";
import { DEDUPE_WINDOW, regroup, regroupSource } from "../dedupe.ts";
import { IngestError } from "../ingest-error.ts";
import { jobs, runs, sources } from "../schema.ts";
import { live, runOutcome } from "./internal.ts";

export interface SourceBefore {
  lastListedAt: number | null;
  lastCompleteRunAt: number | null;
  status: string;
  tier: Tier;
  consecutiveFailures: number;
  failureCount: number;
  listingValidator: string | null;
  mapVersion: string | null;
}

interface FinishArgs {
  runId: string;
  sourceId: string;
  /** When the run started: every row it wrote since then is regrouped, however long it ran. */
  startedAt: number;
  added: number;
  changed: number;
  before: SourceBefore | undefined;
  claimed: Omit<FinalizeInput, "seenIds">;
  seenIds: string[];
  now: number;
  /**
   * The run does not exist yet (an unchanged board finishes in the call that starts it): its row is recorded
   * already finished, after `config` (the source config write, when needed), in the same batch.
   */
  record?: { run: CreateRun; config: BatchItem<"sqlite">[] };
}

/**
 * Closure, health, scheduling and regroup for a run: an open running run, or one recorded finished in the call that
 * starts it (`record`). Only a complete, proven non-empty (or authoritative empty) listing closes or ages
 * jobs; a 304 never does.
 */
export async function finishCore(db: Db, args: FinishArgs): Promise<FinalizeResult> {
  const { runId, sourceId, added, changed, before, claimed, seenIds, now, record } = args;
  // A run may apply postings for hours before it finalizes; reach back to its start (at least DEDUPE_WINDOW).
  const writtenSince = Math.min(args.startedAt, now - DEDUPE_WINDOW);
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
      // A run recorded in the call that starts it has no row yet: it is the first run when there is no other.
      since = first?.startedAt ?? record?.run.startedAt ?? null;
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
  // Every write carries one guard, and closure transitions also the row state read above. An open run: it is
  // still running, so a reaped or concurrent finalize cannot double-count or overwrite it. A run recorded in the
  // call that starts it: its id is new and no live run holds the board, so a replay or a racing start writes
  // nothing. The run row is the batch's last statement, so the guard reads the same state for every write.
  const stillRunning = record
    ? sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${runId}) AND NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.sourceId} = ${sourceId} AND ${runs.status} = 'running' AND ${live(now)})`
    : sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${runId} AND ${runs.status} = 'running')`;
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
    // A closed posting the run could not apply stays closed: reopening it would show its old content until the retry.
    const unapplied = new Set(fin.unappliedIds ?? []);
    const back = open.filter(
      (j) =>
        seen.has(j.postingId) &&
        (j.closedAt === null ? j.absentRuns > 0 : !unapplied.has(j.postingId)),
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
          return j.updatedAt >= writtenSince || regrouped.has(j.id) ? [j.dedupeKey] : [];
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
  // The run listed postings and mapped them with these versions. When they are new to the board (a re-map), the rows it
  // did not re-map keep content from the old versions under a hash that still matches: postings it could not apply and
  // open rows it did not list. Their hash is cleared so each is re-mapped when next listed; nothing else is written.
  const mappedWith =
    !fin.notModified && (listingOk || fin.seenIds.length > 0)
      ? (fin.mapVersion ?? undefined)
      : undefined;
  const stale = new Set<string>();
  if (mappedWith && mappedWith !== before?.mapVersion) {
    for (const id of fin.unappliedIds ?? []) stale.add(id);
    const seen = new Set(fin.seenIds);
    const open = await db
      .select({ postingId: jobs.postingId })
      .from(jobs)
      .where(
        and(eq(jobs.sourceId, sourceId), isNull(jobs.closedAt), sql`${jobs.sourceHash} != ''`),
      );
    for (const j of open) if (!seen.has(j.postingId)) stale.add(j.postingId);
  }
  for (const ids of chunks([...stale], CHUNK)) {
    statements.push(
      db
        .update(jobs)
        .set({ sourceHash: "" })
        .where(
          and(
            eq(jobs.sourceId, sourceId),
            sql`${jobs.postingId} IN ${jsonIds(ids)}`,
            sql`${jobs.sourceHash} != ''`,
            stillRunning,
          ),
        ),
    );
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
      ...(mappedWith ? { mapVersion: mappedWith } : {}),
      ...(listed ? { lastListedAt: now } : {}),
      ...(record ? { lastRunAt: now } : {}),
      nextDueAt: due,
    })
    .where(and(eq(sources.id, sourceId), sql`${sources.status} != 'retiring'`, stillRunning));

  const seenValue = fin.notModified ? null : fin.seenIds.length;
  const closedValue = closureApplied ? closed : null;
  const reopenedValue = closureApplied ? reopened : null;
  // Drizzle names every runs column in schema order, so the recorded row's values follow that order.
  const runStatement = record
    ? db
        .insert(runs)
        .select(
          sql`SELECT ${runId}, ${sourceId}, ${record.run.runnerId}, ${record.run.collectorVersion}, ${record.run.startedAt}, NULL, ${fin.finishedAt}, ${status}, ${fin.requests}, ${seenValue}, 0, 0, ${closedValue}, ${reopenedValue}, ${JSON.stringify(fin.issues)} WHERE ${stillRunning}`,
        )
        .returning({ id: runs.id })
    : db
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
  const results = (await batch(db, [
    ...(record?.config ?? []),
    ...statements,
    sourceStatement,
    runStatement,
  ])) as unknown[];
  // The guard turned false between the read above and this batch: an open run was reaped or finalized, or another
  // start took the board, or this start was replayed. Every guarded statement wrote nothing; say why.
  if (changedRows(results.at(-1), "run finalize") === 0) {
    const [existing] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    if (record && !existing)
      throw new IngestError(409, `Source ${sourceId} is already running (another run started)`);
    return finishedResult(await readRunForFinish(db, runId));
  }
  // A listing that brings a stale source back changes every group its rows belong to, not only the
  // rows written in this run, so all of the source's keys are regrouped. Otherwise only a run that
  // wrote something a group depends on (rows added or changed, closures, reopens) needs a regroup.
  const grouped = added + changed + closed + reopened > 0;
  if (recovered || grouped) {
    if (regroupKeys !== undefined) await regroup(db, regroupKeys, now - STALE_HIDE_DAYS * 86400);
    else await regroupSource(db, sourceId, now, recovered ? null : writtenSince);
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
  startedAt: number;
  added: number;
  changed: number;
  closed: number | null;
  reopened: number | null;
  before: SourceBefore | undefined;
}

export async function readRunForFinish(db: Db, runId: string): Promise<RunFinishState> {
  // The run and its source are read together before the batch advances last_listed_at: a stale source that
  // lists again un-hides its rows. One point read instead of two, on every board finalize.
  const [current] = await db
    .select({
      status: runs.status,
      sourceId: runs.sourceId,
      startedAt: runs.startedAt,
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
      mapVersion: sources.mapVersion,
    })
    .from(runs)
    .leftJoin(sources, eq(sources.id, runs.sourceId))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!current) throw new IngestError(404, `Unknown run ${runId}`);
  return {
    status: current.status,
    sourceId: current.sourceId,
    startedAt: current.startedAt,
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
            mapVersion: current.mapVersion,
          },
  };
}

/** What a finalize that found the run already finished answers: the stored outcome, marked not applied. */
export function finishedResult(
  state: Pick<RunFinishState, "status" | "closed" | "reopened">,
): FinalizeResult {
  return {
    status: state.status === "complete" ? "complete" : "partial",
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
  if (state.status !== "running") return finishedResult(state);
  const { seenIds, ...claimedRest } = claimed;
  return finishCore(db, {
    runId,
    sourceId: state.sourceId,
    startedAt: state.startedAt,
    added: state.added,
    changed: state.changed,
    before: state.before,
    claimed: claimedRest,
    seenIds,
    now,
  });
}
