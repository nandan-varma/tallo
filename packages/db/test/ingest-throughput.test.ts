import { prepareJob } from "@tallo/catalog";
import { type MappedJob, SCHEDULE, type SourceConfig } from "@tallo/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyJobs,
  diffOrFinish,
  finalize,
  jdKey,
  measure,
  memoryBlobs,
  schema,
  startRun,
  syncRun,
} from "../src/index.ts";
import { testDb, writeCost } from "../src/testing.ts";

// Guards the ingest reductions that keep a sweep under D1's burst budget. The same file runs against
// in-memory SQLite (unit) and wrangler's real local D1 (`pnpm test:d1`, project d1-db).

const source: SourceConfig = {
  id: "greenhouse:throughput",
  platform: "greenhouse",
  key: "throughput",
  company: "Throughput Co",
  params: {},
};
const T = 1_800_000_000;
const DAY = 86400;
/** The meter wraps the D1 binding, so exact statement counts are checked in the real-D1 project. */
const realD1 = process.env.TALLO_TEST_DB === "d1";
let db: ReturnType<typeof testDb>;
let blobs: ReturnType<typeof memoryBlobs>;
let n = 0;

const mapped = (id: string, over: Partial<MappedJob> = {}): MappedJob => ({
  postingId: `p${id}`,
  title: `Software Engineer ${id}`,
  description: `Build things ${id}`,
  locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
  compensation: [],
  experience: [],
  extras: {},
  ...over,
});
const finish = (seenIds: string[], now = T, over = {}) => ({
  seenIds,
  listingComplete: true,
  detailsComplete: true,
  emptyIsAuthoritative: false,
  requests: 1,
  finishedAt: now,
  issues: [],
  boardNotFound: false,
  notModified: false,
  validator: "v1",
  ...over,
});
const startId = async (runId: string, now = T) =>
  startRun(db, { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: now }, now);
const start = async (now = T) => {
  const runId = `run-throughput-${String(++n).padStart(4, "0")}`;
  await startId(runId, now);
  return runId;
};
const prepared = (jobs: MappedJob[], version = "a") =>
  Promise.all(jobs.map((job) => prepareJob(job, source, version.repeat(64))));

beforeEach(() => {
  db = testDb();
  blobs = memoryBlobs();
  n = 0;
});

describe("ingest throughput", () => {
  it("startRun answers replay in one probe and a fresh start in one batch plus holder check", async () => {
    const runId = await start(T);
    const replay = await measure(async () => {
      expect(
        await startRun(
          db,
          { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: T },
          T,
        ),
      ).toEqual({ validator: null });
    });
    expect(replay.statements).toBeLessThanOrEqual(4);
    if (realD1) expect(replay.statements).toBe(1);
    await finalize(db, runId, { ...finish([]), emptyIsAuthoritative: true }, T);
    const fresh = await measure(async () => {
      await startId("run-throughput-fresh", T + 1);
    });
    expect(fresh.statements).toBeLessThanOrEqual(4);
    if (realD1) {
      expect(fresh.statements).toBe(4);
      expect(fresh.rows_written).toBe(6);
    }
  });

  it("a first apply pass with no descriptions still skips the stored-row read", async () => {
    const runId = await start(T);
    const [job] = await prepared([mapped("1")]);
    const first = await measure(async () => {
      expect(await applyJobs(db, blobs, runId, [job!.facts], T, { uploaded: [] })).toMatchObject({
        applied: 0,
        missingBlobs: [job!.facts.jdHash],
      });
    });
    // Combined run+source read, then the blob-state probe. No stored-row read.
    expect(first.statements).toBeLessThanOrEqual(2);
    if (realD1) expect(first.statements).toBe(2);
    await blobs.put(jdKey(job!.facts.jdHash), job!.jd);
    const second = await measure(async () => {
      expect(
        await applyJobs(db, blobs, runId, [job!.facts], T, { uploaded: [job!.facts.jdHash] }),
      ).toMatchObject({ applied: 1, missingBlobs: [] });
    });
    expect(second.statements).toBeLessThanOrEqual(10);
    if (realD1) expect(second.statements).toBeLessThanOrEqual(8);
  });

  it("changed postings write their changed columns and regroup from the finalize scan", async () => {
    const jobs = [mapped("1"), mapped("2")];
    const first = await prepared(jobs);
    for (const job of first) await blobs.put(jdKey(job.facts.jdHash), job.jd);
    const run1 = await start(T);
    await applyJobs(
      db,
      blobs,
      run1,
      first.map((p) => p.facts),
      T,
      { uploaded: first.map((p) => p.facts.jdHash) },
    );
    await finalize(db, run1, finish(["p1", "p2"]), T);

    const changed = await prepareJob(
      mapped("1", { title: "Senior Engineer 1", description: "New words 1" }),
      source,
      "b".repeat(64),
    );
    await blobs.put(jdKey(changed.facts.jdHash), changed.jd);
    const run2 = await start(T + DAY);
    const before = writeCost(db);
    const applied = await applyJobs(db, blobs, run2, [changed.facts], T + DAY, {
      uploaded: [changed.facts.jdHash],
    });
    expect(applied).toMatchObject({ applied: 1, missingBlobs: [] });
    expect(writeCost(db).rows - before.rows).toBeGreaterThan(0);
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.postingId, "p1"));
    expect(row).toMatchObject({ title: "Senior Engineer 1", updatedAt: T + DAY });

    const done = await measure(async () => {
      expect(await finalize(db, run2, finish(["p1", "p2"], T + DAY), T + DAY)).toMatchObject({
        status: "complete",
        closureApplied: true,
      });
    });
    // Combined run+source read, open scan, 2-statement write batch, regroup select, source freshness lookup.
    expect(done.statements).toBeLessThanOrEqual(6);
  });

  it("no-change board: startRun creates the running row, then syncRun diffs + finishes in one call", async () => {
    const jobs = [mapped("1"), mapped("2")];
    const list = await prepared(jobs);
    for (const job of list) await blobs.put(jdKey(job.facts.jdHash), job.jd);
    const run1 = await start(T);
    await applyJobs(
      db,
      blobs,
      run1,
      list.map((p) => p.facts),
      T,
      { uploaded: list.map((p) => p.facts.jdHash) },
    );
    await finalize(db, run1, finish(["p1", "p2"]), T);
    const postings = list.map((p) => ({ id: p.facts.postingId, hash: p.facts.sourceHash }));
    const beforeJobs = await db.select().from(schema.jobs).orderBy(schema.jobs.postingId);
    const { seenIds: _s, ...finishBody } = finish([]);

    // Full listing, same hashes: start (running row + lease) then diff + finish.
    const run2 = "run-throughput-sync-1";
    const startFull = await measure(async () => {
      await startId(run2, T + DAY);
    });
    const full = await measure(async () => {
      expect(
        await syncRun(
          db,
          run2,
          { postings, finish: { ...finishBody, finishedAt: T + DAY } },
          T + DAY,
        ),
      ).toMatchObject({
        changed: [],
        finalized: { status: "complete", closureApplied: true, closed: 0, reopened: 0 },
      });
    });
    expect(startFull.statements).toBeLessThanOrEqual(4);
    expect(full.statements).toBeLessThanOrEqual(5);
    if (realD1) {
      expect(startFull.statements).toBe(4);
      expect(startFull.rows_written).toBe(6);
      expect(full.statements).toBe(5);
      expect(full.rows_written).toBe(4);
    }
    expect(await db.select().from(schema.jobs).orderBy(schema.jobs.postingId)).toEqual(beforeJobs);
    const [runRow] = await db.select().from(schema.runs).where(eq(schema.runs.id, run2));
    expect(runRow).toMatchObject({ status: "complete", seen: 2, closed: 0, reopened: 0 });
    const [sourceRow] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, source.id));
    expect(sourceRow).toMatchObject({
      lastRunAt: T + DAY,
      lastListedAt: T + DAY,
      lastStatus: "complete",
      nextDueAt: T + 2 * DAY,
      listingValidator: "v1",
    });

    // 304: start then sync with no postings (no diff, no open scan).
    const run3 = "run-throughput-sync-2";
    const start304 = await measure(async () => {
      await startId(run3, T + 2 * DAY);
    });
    const mod = await measure(async () => {
      expect(
        await syncRun(
          db,
          run3,
          { finish: { ...finishBody, finishedAt: T + 2 * DAY, notModified: true } },
          T + 2 * DAY,
        ),
      ).toMatchObject({
        changed: [],
        finalized: { status: "complete", closureApplied: false, closed: 0, reopened: 0 },
      });
    });
    expect(start304.statements).toBeLessThanOrEqual(4);
    expect(mod.statements).toBeLessThanOrEqual(3);
    if (realD1) {
      expect(start304.statements).toBe(4);
      expect(start304.rows_written).toBe(6);
      expect(mod.statements).toBe(3);
      expect(mod.rows_written).toBe(4);
    }
  });

  it("syncRun keeps rule 2 across absences, partial listings and 304s", async () => {
    const jobs = [mapped("1"), mapped("2")];
    const list = await prepared(jobs);
    for (const job of list) await blobs.put(jdKey(job.facts.jdHash), job.jd);
    const run1 = await start(T);
    await applyJobs(
      db,
      blobs,
      run1,
      list.map((p) => p.facts),
      T,
      { uploaded: list.map((p) => p.facts.jdHash) },
    );
    await finalize(db, run1, finish(["p1", "p2"]), T);
    const p1 = [{ id: "p1", hash: list[0]!.facts.sourceHash }];
    const { seenIds: _s, ...base } = finish([]);
    const sync = async (runId: string, now: number, over: Parameters<typeof finish>[2] = {}) => {
      await startId(runId, now);
      return syncRun(
        db,
        runId,
        { postings: p1, finish: { ...base, finishedAt: now, ...over } },
        now,
      );
    };
    const paused = (id: string) =>
      db.select().from(schema.jobs).where(eq(schema.jobs.postingId, id));

    // A valid 304 (even one claiming an authoritative empty listing) closes and ages nothing.
    await startId("run-sync-304", T + DAY);
    expect(
      await syncRun(
        db,
        "run-sync-304",
        {
          finish: {
            ...base,
            finishedAt: T + DAY,
            notModified: true,
            emptyIsAuthoritative: true,
          },
        },
        T + DAY,
      ),
    ).toMatchObject({ changed: [], finalized: { closureApplied: false, closed: 0 } });
    expect((await paused("p2"))[0]).toMatchObject({ absentRuns: 0, closedAt: null });
    // A partial listing may list fewer postings but never ages anything.
    await sync("run-sync-absent-0", T + 2 * DAY, { listingComplete: false });
    expect((await paused("p2"))[0]).toMatchObject({ absentRuns: 0, closedAt: null });
    // One complete absence ages p2; the second consecutive complete absence closes it.
    await sync("run-sync-absent-1", T + 3 * DAY);
    expect((await paused("p2"))[0]).toMatchObject({ absentRuns: 1, closedAt: null });
    await sync("run-sync-absent-2", T + 4 * DAY);
    expect((await paused("p2"))[0]?.closedAt).toBe(T + 4 * DAY);
  });

  it("syncRun carries progressed and the continueWindow, including the first-run min(runs.startedAt) anchor", async () => {
    const { seenIds: _s, ...base } = finish([]);
    const partial = (over: Parameters<typeof finish>[2] = {}) => ({
      ...base,
      listingComplete: false,
      detailsComplete: false,
      progressed: true,
      validator: null,
      ...over,
    });
    // First-ever run is a progressing budget partial; the running row created at start supplies the
    // min(runs.started_at) anchor inside the 7-day continue window.
    const firstRun = "run-progress-first";
    await startId(firstRun, T);
    const first = await syncRun(db, firstRun, { finish: partial({ finishedAt: T + 10 }) }, T + 10);
    expect(first.finalized).toMatchObject({
      status: "partial",
      applied: true,
      progressed: true,
    });
    const [firstSource] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, source.id));
    expect(firstSource).toMatchObject({
      failureCount: 0,
      nextDueAt: T + 10,
      lastListedAt: T + 10,
    });

    // A complete run resets last_complete_run_at; a progressing partial inside the window keeps it and is
    // due immediately; outside the window it is an ordinary failed partial.
    const completeRun = "run-progress-complete";
    await startId(completeRun, T + 20);
    await syncRun(
      db,
      completeRun,
      {
        postings: [],
        finish: {
          ...base,
          finishedAt: T + 20,
          listingComplete: true,
          emptyIsAuthoritative: true,
          validator: null,
        },
      },
      T + 20,
    );
    const insideAt = T + 20 + SCHEDULE.continueWindow - 1;
    await startId("run-progress-inside", insideAt);
    const inside = await syncRun(
      db,
      "run-progress-inside",
      { finish: partial({ finishedAt: insideAt }) },
      insideAt,
    );
    expect(inside.finalized).toMatchObject({ status: "partial", progressed: true });
    expect(
      (await db.select().from(schema.sources).where(eq(schema.sources.id, source.id)))[0],
    ).toMatchObject({
      failureCount: 0,
      nextDueAt: insideAt,
      lastCompleteRunAt: T + 20,
    });

    const outsideAt = T + 20 + SCHEDULE.continueWindow;
    await startId("run-progress-outside", outsideAt);
    const outside = await syncRun(
      db,
      "run-progress-outside",
      { finish: partial({ finishedAt: outsideAt }) },
      outsideAt,
    );
    expect(outside.finalized).toMatchObject({
      status: "partial",
      applied: true,
      progressed: false,
    });
    const [outsideSource] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, source.id));
    expect(outsideSource?.failureCount).toBe(1);
    expect(outsideSource?.nextDueAt).toBeGreaterThan(outsideAt);

    // Replaying the finished outside run is a no-op finalize reporting applied:false.
    const replay = await syncRun(
      db,
      "run-progress-outside",
      { finish: partial({ finishedAt: outsideAt }) },
      outsideAt,
    );
    expect(replay.finalized).toMatchObject({ applied: false, status: "partial" });
  });

  it("syncRun leaves a changed board running and returns its changed ids", async () => {
    const jobs = [mapped("1")];
    const list = await prepared(jobs);
    for (const job of list) await blobs.put(jdKey(job.facts.jdHash), job.jd);
    const run1 = await start(T);
    await applyJobs(
      db,
      blobs,
      run1,
      list.map((p) => p.facts),
      T,
      { uploaded: list.map((p) => p.facts.jdHash) },
    );
    await finalize(db, run1, finish(["p1"]), T);
    const changed = await prepareJob(
      mapped("1", { title: "Changed Engineer" }),
      source,
      "b".repeat(64),
    );
    const { seenIds: _s, ...finishBody } = finish([]);
    const run2 = "run-throughput-sync-changed";
    await startId(run2, T + DAY);
    const result = await syncRun(
      db,
      run2,
      { postings: [{ id: "p1", hash: changed.facts.sourceHash }], finish: finishBody },
      T + DAY,
    );
    expect(result).toEqual({ changed: ["p1"] });
    const [runRow] = await db.select().from(schema.runs).where(eq(schema.runs.id, run2));
    expect(runRow?.status).toBe("running");
  });

  it("an unchanged board on the legacy two-call path costs 4 statements to start and 5 to diff-or-finish", async () => {
    const jobs = [mapped("1"), mapped("2")];
    const list = await prepared(jobs);
    for (const job of list) await blobs.put(jdKey(job.facts.jdHash), job.jd);
    const run1 = await start(T);
    await applyJobs(
      db,
      blobs,
      run1,
      list.map((p) => p.facts),
      T,
      { uploaded: list.map((p) => p.facts.jdHash) },
    );
    await finalize(db, run1, finish(["p1", "p2"]), T);
    const postings = list.map((p) => ({ id: p.facts.postingId, hash: p.facts.sourceHash }));
    const { seenIds: _s, ...rest } = finish([]);
    const run2 = `run-throughput-${String(++n).padStart(4, "0")}`;
    const startCost = await measure(async () => {
      await startRun(
        db,
        { runId: run2, source, runnerId: "mac", collectorVersion: "t", startedAt: T + DAY },
        T + DAY,
      );
    });
    expect(startCost.statements).toBeLessThanOrEqual(4);
    if (realD1) expect(startCost.statements).toBe(4);
    const diffCost = await measure(async () => {
      const result = await diffOrFinish(db, run2, postings, rest, T + DAY);
      expect(result.changed).toEqual([]);
      expect(result.finalized?.status).toBe("complete");
    });
    expect(diffCost.statements).toBeLessThanOrEqual(5);
    if (realD1) expect(diffCost.statements).toBe(5);
  });
});
