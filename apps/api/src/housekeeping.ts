import type { HousekeepingStep } from "@tallo/db";

/**
 * Closed jobs purged per hourly invocation. Each call runs up to `limit / 1,000` D1 batches of at
 * most 1,000 jobs (each batch atomically deletes its page and queues the distinct unreferenced
 * hashes, skipping hashes another job still references). Tune this constant to the D1 write
 * allowance: `writeCost` measures ~4.04 changed rows + 8 opened index entries per purged job (the
 * job row, 5 real job index rows, FTS trigger shadow rows, one `blob_gc` row and its primary-key
 * index; partial indexes overcount), and GC's later queue-row delete adds 1 row + 1 index entry
 * (~14 rows/job conservatively, ~10–12 actual D1 rows). Steady need is ≈1,100/h; the backlog is
 * drained by the operator with `tallo maintenance purge`.
 */
export const PURGE_JOBS_PER_RUN = 2000;
/**
 * Queued description hashes drained per hourly invocation. Each hash costs one R2 read/head
 * (Class B; Get for unreferenced, Head for referenced) and batched `deleteMany` (delete is free);
 * a Put only occurs when a concurrent ingest reused a hash during the race, and a referenced-
 * missing hash is repaired with one batched D1 update. The paid Worker default is 10,000
 * subrequests per invocation (wrangler.json sets no lower `limits.subrequests`; `apps/api/wrangler.json`
 * sets only `limits.cpu_ms`). Worst case for 3,000 hashes is 3,000 reads + 3,000 rare Puts + ~150
 * batch D1/R2 calls ≈ 6,200; purge (2 batches of ≤1,000 jobs) adds ~12 D1 calls, prune one batched
 * delete, regroup a few hundred, scratch 8 pages (~24 calls) and site stats ~100 → still >3,000
 * headroom under 10,000.
 */
export const BLOB_GC_PER_RUN = 3000;
/** R2 list pages of `work/` inspected per hourly invocation (1 page = up to 1,000 keys). */
export const SCRATCH_PAGES_PER_RUN = 8;
/**
 * Regroup pages per hourly invocation (each page is up to 3000 keys, and costs roughly 20-80 subrequests). The
 * unfinished pass is recorded after each page, so the next hour resumes it.
 */
export const MAX_REGROUP_PAGES = 4;

export interface HousekeepingBlobGc {
  selected: number;
  deleted: number;
  referenced: number;
  restored: number;
  repaired: number;
  missing: number;
  bytes: number;
}

export interface HousekeepingScratch {
  seen: number;
  eligible: number;
  deleted: number;
  bytes: number;
  nextCursor: string | null;
}

/** The hourly housekeeping steps, each already bound to its database and blob store. */
export interface Housekeeping {
  reapStaleRuns(): Promise<number>;
  repairSchedule(): Promise<number>;
  /** Deletes up to `limit` closed jobs and returns how many it deleted. */
  purgeClosed(limit: number): Promise<number>;
  blobGc(limit: number): Promise<HousekeepingBlobGc>;
  pruneRuns(): Promise<{ packs: number; runs: number }>;
  /** Lists up to `pages` R2 pages of `work/` scratch. */
  scratchGc(pages: number): Promise<HousekeepingScratch>;
  /**
   * One regroup page. `after` is the cursor the previous page returned; undefined resumes the unfinished pass
   * recorded by an earlier invocation, or starts a new one. `next` is null when the pass is complete.
   */
  regroupPage(after: string | undefined): Promise<{
    next: string | null;
    keys?: number;
    changed?: number;
  }>;
}

export interface HousekeepingEvent {
  step: string;
  outcome: "error" | "budget";
  error?: string;
}

export interface HousekeepingSummary {
  startedAt: number;
  finishedAt: number;
  ms: number;
  steps: HousekeepingStep[];
}

const message = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

/**
 * Runs every hourly step, in order, each in isolation: a step that throws is reported and the rest
 * still run. Each step does a bounded amount of work per invocation. A step that stops with work
 * left reports `budget`, and the next invocation continues from the state it left behind. The
 * returned summary (one object for the whole pass, not one row write per step) is handed to
 * `save` when given, which is the caller's single `housekeeping_runs` upsert.
 */
export async function housekeeping(
  ops: Housekeeping,
  report: (event: HousekeepingEvent) => void,
  save?: (summary: HousekeepingSummary) => Promise<void>,
): Promise<HousekeepingSummary> {
  type StepRun = { counts: Record<string, number>; budget: boolean };
  const steps: [string, () => Promise<StepRun>][] = [
    [
      "reapStaleRuns",
      async () => ({ counts: { reaped: await ops.reapStaleRuns() }, budget: false }),
    ],
    [
      "repairSchedule",
      async () => ({ counts: { repaired: await ops.repairSchedule() }, budget: false }),
    ],
    [
      "purgeClosed",
      async () => {
        const purged = await ops.purgeClosed(PURGE_JOBS_PER_RUN);
        return { counts: { purged }, budget: purged >= PURGE_JOBS_PER_RUN };
      },
    ],
    [
      "blobGc",
      async () => {
        const result = await ops.blobGc(BLOB_GC_PER_RUN);
        return {
          counts: {
            selected: result.selected,
            deleted: result.deleted,
            referenced: result.referenced,
            restored: result.restored,
            repaired: result.repaired,
            missing: result.missing,
            bytes: result.bytes,
          },
          budget: result.selected >= BLOB_GC_PER_RUN,
        };
      },
    ],
    [
      "pruneRuns",
      async () => {
        const result = await ops.pruneRuns();
        return { counts: { packs: result.packs, runs: result.runs }, budget: false };
      },
    ],
    [
      "scratchGc",
      async () => {
        const result = await ops.scratchGc(SCRATCH_PAGES_PER_RUN);
        return {
          counts: {
            seen: result.seen,
            eligible: result.eligible,
            deleted: result.deleted,
            bytes: result.bytes,
          },
          budget: result.nextCursor !== null,
        };
      },
    ],
    [
      "regroup",
      async () => {
        let after: string | undefined;
        let keys = 0;
        let changed = 0;
        let pages = 0;
        for (let page = 0; page < MAX_REGROUP_PAGES; page++) {
          const result = await ops.regroupPage(after);
          keys += result.keys ?? 0;
          changed += result.changed ?? 0;
          pages++;
          if (result.next === null) return { counts: { keys, changed, pages }, budget: false };
          after = result.next;
        }
        return { counts: { keys, changed, pages }, budget: true };
      },
    ],
  ];

  const startedMs = Date.now();
  const startedAt = Math.floor(startedMs / 1000);
  const records: HousekeepingStep[] = [];
  for (const [step, run] of steps) {
    const stepMs = Date.now();
    const stepAt = Math.floor(stepMs / 1000);
    try {
      const { counts, budget } = await run();
      if (budget) report({ step, outcome: "budget" });
      records.push({
        step,
        ok: true,
        error: null,
        counts,
        startedAt: stepAt,
        ms: Date.now() - stepMs,
      });
    } catch (error) {
      const errorMessage = message(error);
      report({ step, outcome: "error", error: errorMessage });
      records.push({
        step,
        ok: false,
        error: errorMessage,
        counts: {},
        startedAt: stepAt,
        ms: Date.now() - stepMs,
      });
    }
  }
  const finishedMs = Date.now();
  const summary: HousekeepingSummary = {
    startedAt,
    finishedAt: Math.floor(finishedMs / 1000),
    ms: finishedMs - startedMs,
    steps: records,
  };
  if (save) {
    try {
      await save(summary);
    } catch (error) {
      report({ step: "housekeeping", outcome: "error", error: message(error) });
    }
  }
  return summary;
}
