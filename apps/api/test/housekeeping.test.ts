import {
  type HousekeepingStep,
  purgeClosed,
  rebuildDuplicates,
  saveHousekeepingRun,
  schema,
} from "@tallo/db";
import { testDb } from "@tallo/db/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  BLOB_GC_PER_RUN,
  type Housekeeping,
  type HousekeepingEvent,
  housekeeping,
  MAX_REGROUP_PAGES,
  PURGE_JOBS_PER_RUN,
  SCRATCH_PAGES_PER_RUN,
} from "../src/housekeeping.ts";

/** Fakes that succeed quietly; a test overrides the step it cares about. */
function fakes(over: Partial<Housekeeping> = {}): Housekeeping {
  return {
    reapStaleRuns: vi.fn(async () => 0),
    repairSchedule: vi.fn(async () => 0),
    purgeClosed: vi.fn(async () => 0),
    blobGc: vi.fn(async () => ({
      selected: 0,
      deleted: 0,
      referenced: 0,
      restored: 0,
      repaired: 0,
      missing: 0,
      bytes: 0,
    })),
    pruneRuns: vi.fn(async () => ({ packs: 0, runs: 0 })),
    scratchGc: vi.fn(async () => ({
      seen: 0,
      eligible: 0,
      deleted: 0,
      bytes: 0,
      nextCursor: null,
    })),
    regroupPage: vi.fn(async () => ({ next: null })),
    ...over,
  };
}

const run = (
  ops: Housekeeping,
  save?: (summary: Parameters<typeof saveHousekeepingRun>[1]) => Promise<void>,
) => {
  const events: HousekeepingEvent[] = [];
  return housekeeping(ops, (event) => events.push(event), save).then(() => events);
};

describe("hourly housekeeping", () => {
  it("runs every step, in order, when all succeed", async () => {
    const order: string[] = [];
    const ops = fakes({
      reapStaleRuns: async () => {
        order.push("reap");
        return 0;
      },
      repairSchedule: async () => {
        order.push("repair");
        return 0;
      },
      purgeClosed: async () => {
        order.push("purge");
        return 0;
      },
      blobGc: async () => {
        order.push("blob");
        return {
          selected: 0,
          deleted: 0,
          referenced: 0,
          restored: 0,
          repaired: 0,
          missing: 0,
          bytes: 0,
        };
      },
      pruneRuns: async () => {
        order.push("prune");
        return { packs: 0, runs: 0 };
      },
      scratchGc: async () => {
        order.push("scratch");
        return { seen: 0, eligible: 0, deleted: 0, bytes: 0, nextCursor: null };
      },
      regroupPage: async () => {
        order.push("regroup");
        return { next: null };
      },
    });
    expect(await run(ops)).toEqual([]);
    expect(order).toEqual(["reap", "repair", "purge", "blob", "prune", "scratch", "regroup"]);
  });

  it("a step that throws is reported, and every other step still runs", async () => {
    const ops = fakes({
      repairSchedule: async () => {
        throw new Error("D1 exploded");
      },
    });
    const events = await run(ops);
    expect(events).toEqual([{ step: "repairSchedule", outcome: "error", error: "D1 exploded" }]);
    expect(ops.reapStaleRuns).toHaveBeenCalledOnce();
    expect(ops.purgeClosed).toHaveBeenCalledOnce();
    expect(ops.blobGc).toHaveBeenCalledOnce();
    expect(ops.pruneRuns).toHaveBeenCalledOnce();
    expect(ops.scratchGc).toHaveBeenCalledOnce();
    expect(ops.regroupPage).toHaveBeenCalledOnce();
  });

  it("a failing purge does not skip pruning or regrouping", async () => {
    const ops = fakes({
      purgeClosed: async () => {
        throw new Error("blob store down");
      },
    });
    const events = await run(ops);
    expect(events.map((e) => e.step)).toEqual(["purgeClosed"]);
    expect(ops.pruneRuns).toHaveBeenCalledOnce();
    expect(ops.regroupPage).toHaveBeenCalledOnce();
  });

  it("truncates a long error message", async () => {
    const ops = fakes({
      reapStaleRuns: async () => {
        throw new Error("x".repeat(1000));
      },
    });
    const [event] = await run(ops);
    expect(event?.error).toHaveLength(300);
  });

  it("purges one bounded batch per invocation, and reports a budget only when more may be waiting", async () => {
    const ops = fakes({ purgeClosed: vi.fn(async () => PURGE_JOBS_PER_RUN) });
    expect(await run(ops)).toEqual([{ step: "purgeClosed", outcome: "budget" }]);
    expect(ops.purgeClosed).toHaveBeenCalledOnce();
    expect(ops.purgeClosed).toHaveBeenCalledWith(PURGE_JOBS_PER_RUN);

    const short = fakes({ purgeClosed: vi.fn(async () => PURGE_JOBS_PER_RUN - 1) });
    expect(await run(short)).toEqual([]);
  });

  it("bounds blob GC and scratch pages per invocation", async () => {
    const ops = fakes({
      blobGc: vi.fn(async () => ({
        selected: BLOB_GC_PER_RUN,
        deleted: BLOB_GC_PER_RUN,
        referenced: 0,
        restored: 0,
        repaired: 0,
        missing: 0,
        bytes: 1,
      })),
      scratchGc: vi.fn(async () => ({
        seen: 1,
        eligible: 1,
        deleted: 1,
        bytes: 1,
        nextCursor: "more",
      })),
    });
    expect(await run(ops)).toEqual([
      { step: "blobGc", outcome: "budget" },
      { step: "scratchGc", outcome: "budget" },
    ]);
    expect(ops.blobGc).toHaveBeenCalledWith(BLOB_GC_PER_RUN);
    expect(ops.scratchGc).toHaveBeenCalledWith(SCRATCH_PAGES_PER_RUN);
  });

  it("records a step failure in the single pass summary and saves one row", async () => {
    const db = testDb();
    const ops = fakes({
      repairSchedule: async () => {
        throw new Error("D1 exploded");
      },
    });
    const events = await run(ops, (summary) => saveHousekeepingRun(db, summary));
    expect(events).toEqual([{ step: "repairSchedule", outcome: "error", error: "D1 exploded" }]);
    const rows = await db.select().from(schema.housekeepingRuns);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(1);
    const failed = (rows[0]!.steps as HousekeepingStep[]).find(
      (step) => step.step === "repairSchedule",
    );
    expect(failed).toMatchObject({ ok: false, error: "D1 exploded", counts: {} });
    expect(rows[0]?.steps).toHaveLength(7);
  });

  it("regroup starts by resuming (undefined cursor), then follows each returned cursor", async () => {
    const pages = [{ next: "k1" }, { next: "k2" }, { next: null }];
    const ops = fakes({ regroupPage: vi.fn(async () => pages.shift() ?? { next: null }) });
    expect(await run(ops)).toEqual([]);
    expect(vi.mocked(ops.regroupPage).mock.calls.map((c) => c[0])).toEqual([undefined, "k1", "k2"]);
  });

  it("bounds the regroup loop per invocation and reports that it stopped", async () => {
    const ops = fakes({ regroupPage: vi.fn(async () => ({ next: "more" })) });
    const events = await run(ops);
    expect(ops.regroupPage).toHaveBeenCalledTimes(MAX_REGROUP_PAGES);
    expect(events).toEqual([{ step: "regroup", outcome: "budget" }]);
  });

  it("a regroup error stops only regroup", async () => {
    const ops = fakes({
      regroupPage: async () => {
        throw new Error("boom");
      },
    });
    const events = await run(ops);
    expect(events).toEqual([{ step: "regroup", outcome: "error", error: "boom" }]);
  });
});

describe("hourly housekeeping against a database", () => {
  const NOW = 2_000_000_000;
  const HOUR = 3600;
  const DAY = 86400;

  /** Insert one job row. Duplicates share a `key`; closed rows are closed long ago. */
  async function job(
    db: ReturnType<typeof testDb>,
    n: number,
    fields: {
      key?: string | null;
      updatedAt?: number;
      closedAt?: number | null;
      dupOf?: number | null;
      jdHash?: string;
    },
  ): Promise<number> {
    const [inserted] = await db
      .insert(schema.jobs)
      .values({
        sourceId: "fresh",
        postingId: `p${n}`,
        company: "Acme",
        companySlug: "acme",
        title: `Engineer ${n}`,
        jdHash: fields.jdHash ?? `h${n}`,
        jdBytes: 1,
        sourceHash: `s${n}`,
        excerpt: "",
        facts: {},
        sortAt: NOW,
        firstSeenAt: NOW,
        updatedAt: fields.updatedAt ?? NOW - HOUR,
        dedupeKey: fields.key ?? null,
        dupOf: fields.dupOf ?? null,
        closedAt: fields.closedAt ?? null,
      })
      .returning({ id: schema.jobs.id });
    return inserted?.id ?? 0;
  }

  async function freshSource(db: ReturnType<typeof testDb>) {
    await db.insert(schema.sources).values({
      id: "fresh",
      platform: "lever",
      key: "fresh",
      company: "Acme",
      companySlug: "acme",
      params: {},
      lastListedAt: NOW,
    });
  }

  it("purgeClosed deletes a bounded batch and enqueues each distinct released hash once", async () => {
    const db = testDb();
    for (let n = 0; n < 4; n++) await job(db, n, { closedAt: NOW - 60 * DAY, jdHash: "shared" });
    await job(db, 4, { closedAt: NOW - 60 * DAY, jdHash: "other" });
    await job(db, 5, { closedAt: NOW - 10 * DAY, jdHash: "recent" }); // not old enough
    await job(db, 6, { closedAt: null, jdHash: "open" });

    expect(await purgeClosed(db, 30, NOW, 3)).toBe(3);
    expect(await db.select().from(schema.jobs)).toHaveLength(4);
    // The fourth shared-hash row still references the description, so nothing is queued yet.
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);

    expect(await purgeClosed(db, 30, NOW, 10)).toBe(2);
    expect(await db.select().from(schema.jobs)).toHaveLength(2);
    const queued = await db.select().from(schema.blobGc);
    expect(queued.map((r) => r.hash).sort()).toEqual(["other", "shared"]);
    expect(queued.every((r) => r.queuedAt === NOW)).toBe(true);
  });

  it("two budget-limited invocations together finish a regroup backlog", async () => {
    const db = testDb();
    await freshSource(db);
    // Six keys, each a canonical and a duplicate written with dup_of unset: the pass has to repair every one.
    const pairs: { canonical: number; duplicate: number }[] = [];
    for (let k = 0; k < 6; k++) {
      const canonical = await job(db, 100 + 2 * k, { key: `K-${k}` });
      const duplicate = await job(db, 101 + 2 * k, { key: `K-${k}` });
      pairs.push({ canonical, duplicate });
    }
    // Two candidates per page: the backlog outlasts one invocation's MAX_REGROUP_PAGES pages, and two invocations finish it.
    const ops: Housekeeping = {
      reapStaleRuns: async () => 0,
      repairSchedule: async () => 0,
      purgeClosed: async () => 0,
      blobGc: async () => ({
        selected: 0,
        deleted: 0,
        referenced: 0,
        restored: 0,
        repaired: 0,
        missing: 0,
        bytes: 0,
      }),
      pruneRuns: async () => ({ packs: 0, runs: 0 }),
      scratchGc: async () => ({
        seen: 0,
        eligible: 0,
        deleted: 0,
        bytes: 0,
        nextCursor: null,
      }),
      regroupPage: (after) => rebuildDuplicates(db, NOW, { limit: 3, after }),
    };

    const first = await run(ops);
    expect(first).toEqual([{ step: "regroup", outcome: "budget" }]);
    expect(await checkpoint(db)).toBeUndefined();
    expect(await progressRow(db)).toBeDefined();

    // The second invocation resumes the recorded cursor and completes the pass within its budget.
    expect(await run(ops)).toEqual([]);
    expect(await checkpoint(db)).toBe(NOW);
    expect(await progressRow(db)).toBeUndefined();
    for (const { canonical, duplicate } of pairs) {
      const [row] = await db
        .select({ dupOf: schema.jobs.dupOf })
        .from(schema.jobs)
        .where(eq(schema.jobs.id, duplicate));
      expect(row?.dupOf).toBe(canonical);
    }
  });

  const checkpoint = async (db: ReturnType<typeof testDb>) =>
    (await db.select().from(schema.regroupState).where(eq(schema.regroupState.id, 1)))[0]
      ?.checkedAt;
  const progressRow = async (db: ReturnType<typeof testDb>) =>
    (await db.select().from(schema.regroupProgress).where(eq(schema.regroupProgress.id, 1)))[0];
});
