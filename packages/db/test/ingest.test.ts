import { prepareJob } from "@tallo/catalog";
import { type MappedJob, nextDueAt, type SourceConfig } from "@tallo/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyJobs,
  drainBlobGc,
  finalize,
  heartbeatRuns,
  jdKey,
  listSources,
  memoryBlobs,
  purgeClosed,
  reapStaleRuns,
  reviveSources,
  schema,
  syncRun,
} from "../src/index.ts";
import { getJob, inspectJobs, startRun, testDb } from "../src/testing.ts";

const source: SourceConfig = {
  id: "greenhouse:acme",
  platform: "greenhouse",
  key: "acme",
  company: "Acme Corp",
  params: {},
};
const loc = (text: string, countryCode: string) => ({ text, countryCode, primary: true });

const mapped = (postingId: string, over: Partial<MappedJob> = {}): MappedJob => ({
  postingId,
  title: `Software Engineer ${postingId}`,
  description: `Build things ${postingId}`,
  locations: [loc("Austin, TX", "US")],
  compensation: [],
  experience: [],
  extras: {},
  ...over,
});

const T = Math.floor(Date.now() / 1000);
let db: ReturnType<typeof testDb>;
let blobs: ReturnType<typeof memoryBlobs>;
let n = 0;
const fin = (seenIds: string[], over = {}) => ({
  seenIds,
  listingComplete: true,
  detailsComplete: true,
  emptyIsAuthoritative: false,
  requests: 1,
  finishedAt: 1,
  issues: [],
  boardNotFound: false,
  notModified: false,
  ...over,
});
const runOf = (now = T + 1000) => ({
  runId: `run-${String(++n).padStart(6, "0")}`,
  source,
  runnerId: "mac",
  collectorVersion: "t",
  startedAt: now,
});
/** A run in its details phase, as a changed board leaves it. */
const start = async (now = T + 1000) => {
  const run = runOf(now);
  await startRun(db, run, now);
  return run.runId;
};
/** Prepare, upload blobs, apply: what the runner does. */
async function ingest(runId: string, jobs: MappedJob[], hash = "a".repeat(64), now = T + 1000) {
  const prepared = await Promise.all(jobs.map((j) => prepareJob(j, source, hash)));
  for (const p of prepared) await blobs.put(jdKey(p.facts.jdHash), p.jd);
  return applyJobs(
    db,
    blobs,
    runId,
    prepared.map((p) => p.facts),
    now,
    { uploaded: prepared.map((p) => p.facts.jdHash) },
  );
}

beforeEach(() => {
  db = testDb();
  blobs = memoryBlobs();
});

describe("ingest", () => {
  it("applies jobs, reports what changed, and is searchable", async () => {
    const run = await start();
    expect(await ingest(run, [mapped("1"), mapped("2")])).toMatchObject({
      applied: 2,
      missingBlobs: [],
    });
    const hit = await inspectJobs(db, { q: "software eng", limit: 10 });
    expect(hit.jobs.map((j) => j.company)).toEqual(["Acme Corp", "Acme Corp"]);
    expect((await inspectJobs(db, { q: "nonexistent", limit: 10 })).jobs).toHaveLength(0);
  });

  it("skips jobs whose JD blob is missing and reports the hash", async () => {
    const run = await start();
    const [p] = [await prepareJob(mapped("1"), source, "a".repeat(64))];
    const result = await applyJobs(db, blobs, run, [p!.facts], T + 1000, { uploaded: [] });
    expect(result).toEqual({
      applied: 0,
      invalid: [],
      bounded: [],
      missingBlobs: [p!.facts.jdHash],
    });
  });

  it("lists every job the source gave, whatever its place or kind of work", async () => {
    const run = await start();
    await ingest(run, [
      mapped("1"),
      mapped("2", { title: "Registered Nurse", locations: [loc("Berlin, Germany", "DE")] }),
    ]);
    expect((await inspectJobs(db, { limit: 10 })).jobs).toHaveLength(2);
  });

  it("shows the source's stated pay line in its own interval, and never parses prose", async () => {
    const run = await start();
    await ingest(run, [
      mapped("1", {
        compensation: [{ min: 50, max: 60, currency: "USD", interval: "hour", component: "base" }],
      }),
      mapped("2", { description: "Pay $200,000 - $250,000 per year." }),
    ]);
    const pay = Object.fromEntries(
      (await inspectJobs(db, { limit: 10 })).jobs.map((j) => [j.title, j.pay]),
    );
    expect(pay).toEqual({
      "Software Engineer 1": "USD 50-60 per hour",
      "Software Engineer 2": null,
    });
  });
});

describe("syncRun", () => {
  const { seenIds: _s, ...finish } = fin([]);
  const row = async (id: string) =>
    (await db.select().from(schema.runs).where(eq(schema.runs.id, id)))[0]!;
  const sync = (
    run: ReturnType<typeof runOf>,
    postings: { id: string; hash: string }[],
    body: typeof finish,
    now = run.startedAt,
  ) => syncRun(db, { run, postings, finish: body }, now);
  const listedOnce = async () => {
    const first = await start();
    await ingest(first, [mapped("1")], "a".repeat(64));
    await finalize(db, first, fin(["1"]));
    return first;
  };

  it("answers only new or changed postings and leaves the run open for them", async () => {
    await listedOnce();
    const run = runOf(T + 2000);
    const result = await sync(
      run,
      [
        { id: "1", hash: "a".repeat(64) },
        { id: "2", hash: "b".repeat(64) },
      ],
      finish,
    );
    expect(result).toEqual({ changed: ["2"] });
    expect((await row(run.runId)).status).toBe("running");
    // A replay (its answer was lost) opens nothing new and answers the same ids.
    expect(await sync(run, [{ id: "2", hash: "b".repeat(64) }], finish)).toEqual({
      changed: ["2"],
    });
    expect(await db.select().from(schema.runs)).toHaveLength(2);
  });

  it("records the run finished, exactly like finalize, when nothing changed; a replay is idempotent", async () => {
    await listedOnce();
    const run = runOf(T + 2000);
    const posting = [{ id: "1", hash: "a".repeat(64) }];
    const result = await sync(run, posting, finish);
    expect(result.changed).toEqual([]);
    expect(result.finalized).toMatchObject({ status: "complete", closed: 0 });
    expect(await row(run.runId)).toMatchObject({
      status: "complete",
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: T + 2000,
      heartbeatAt: null,
      finishedAt: 1,
      requests: 1,
      seen: 1,
      added: 0,
      changed: 0,
      closed: 0,
      reopened: 0,
      issues: [],
    });
    expect(await sync(run, posting, finish)).toEqual({
      ...result,
      finalized: { ...result.finalized!, applied: false },
    });
    expect(await db.select().from(schema.runs)).toHaveLength(2);
  });

  it("refuses to start while a live run holds the board, and an unchanged board writes nothing", async () => {
    const first = await listedOnce();
    const holder = await start(T + 2000);
    const before = await db.select().from(schema.sources);
    await expect(
      sync(runOf(T + 2100), [{ id: "1", hash: "a".repeat(64) }], finish),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      sync(runOf(T + 2100), [{ id: "1", hash: "b".repeat(64) }], finish),
    ).rejects.toMatchObject({ status: 409 });
    expect(await db.select().from(schema.sources)).toEqual(before);
    expect((await db.select().from(schema.runs)).map((r) => r.id).sort()).toEqual(
      [holder, first].sort(),
    );
  });

  it("refuses a retiring board", async () => {
    await listedOnce();
    await db.update(schema.sources).set({ status: "retiring" });
    await expect(sync(runOf(T + 2000), [], finish)).rejects.toMatchObject({ status: 409 });
  });

  it("registers a new board and records its first run in the same batch", async () => {
    const run = runOf(T + 2000);
    const result = await sync(run, [], { ...finish, emptyIsAuthoritative: true });
    expect(result.finalized).toMatchObject({ status: "complete", applied: true });
    expect((await listSources(db))[0]).toMatchObject({
      id: source.id,
      company: "Acme Corp",
      lastRunAt: T + 2000,
      lastStatus: "complete",
    });
  });

  it("a partial listing never closes through it", async () => {
    const first = await start();
    await ingest(first, [mapped("1"), mapped("2")], "a".repeat(64));
    await finalize(db, first, fin(["1", "2"]));
    for (const now of [T + 2000, T + 3000, T + 4000]) {
      const result = await sync(runOf(now), [{ id: "1", hash: "a".repeat(64) }], {
        ...finish,
        listingComplete: false,
      });
      expect(result.finalized).toMatchObject({ status: "partial", closureApplied: false });
    }
    expect((await inspectJobs(db, { limit: 50 })).jobs).toHaveLength(2);
  });

  it("still closes after consecutive complete absences, as finalize does", async () => {
    const first = await start();
    await ingest(first, [mapped("1"), mapped("2")], "a".repeat(64));
    await finalize(db, first, fin(["1", "2"]));
    const posting = [{ id: "1", hash: "a".repeat(64) }];
    const a = await sync(runOf(T + 2000), posting, finish);
    const b = await sync(runOf(T + 3000), posting, finish);
    expect([a.finalized?.closed, b.finalized?.closed]).toEqual([0, 1]);
  });
});

describe("closure", () => {
  const listed = async (ids: string[], now: number, over = {}) => {
    const run = await start(now);
    await ingest(
      run,
      ids.map((id) => mapped(id)),
      "a".repeat(64),
      now,
    );
    return finalize(db, run, fin(ids, over), now);
  };
  const open = async () => (await inspectJobs(db, { limit: 50 })).jobs.length;

  it("closes a job only after consecutive complete runs omit it, and reopens on return", async () => {
    await listed(["1", "2"], T + 1000);
    expect(await open()).toBe(2);
    const emptyRun = async (now: number, over = {}) => {
      const run = await start(now);
      return finalize(db, run, fin(["1"], over), now);
    };
    expect((await emptyRun(T + 2000)).closed).toBe(0);
    expect(await open()).toBe(2);
    expect((await emptyRun(T + 3000)).closed).toBe(1);
    expect(await open()).toBe(1);
    const back = await start(T + 4000); // job 2 is unchanged, so the runner sends no facts for it
    expect(await finalize(db, back, fin(["1", "2"]), T + 4000)).toMatchObject({ reopened: 1 });
    expect(await open()).toBe(2);
  });

  it("never closes on an incomplete run", async () => {
    await listed(["1", "2"], T + 1000);
    for (const now of [T + 2000, T + 3000, T + 4000]) {
      const run = await start(now);
      expect(await finalize(db, run, fin(["1"], { listingComplete: false }), now)).toMatchObject({
        status: "partial",
        closureApplied: false,
      });
    }
    expect(await open()).toBe(2);
  });

  it("does not treat an ambiguous empty listing as proof, but does an authoritative one", async () => {
    await listed(["1"], T + 1000);
    for (const now of [T + 2000, T + 3000]) {
      const run = await start(now);
      expect((await finalize(db, run, fin([]), now)).closureApplied).toBe(false);
    }
    expect(await open()).toBe(1);
    for (const now of [T + 4000, T + 5000]) {
      const run = await start(now);
      await finalize(db, run, fin([], { emptyIsAuthoritative: true }), now);
    }
    expect(await open()).toBe(0);
  });

  it("finalize is idempotent", async () => {
    const run = await start();
    const first = await finalize(db, run, fin(["1"]));
    expect(await finalize(db, run, fin(["1"]))).toEqual({ ...first, applied: false });
  });

  it("purges long-closed jobs and queues their orphaned blobs for GC", async () => {
    await listed(["1", "2"], T + 1000);
    for (const now of [T + 2000, T + 3000]) {
      const run = await start(now);
      await finalize(db, run, fin(["1"]), now);
    }
    const closed = (await inspectJobs(db, { limit: 10 })).jobs.find((j) => j.title.endsWith("2"));
    expect(closed).toBeUndefined();
    const purgeAt = T + 3000 + 31 * 86400;
    expect(await purgeClosed(db, 30, purgeAt)).toBe(1);
    expect(await db.select().from(schema.blobGc)).toHaveLength(1);
    expect(blobs.keys()).toHaveLength(2);
    await drainBlobGc(db, blobs, purgeAt + 3601);
    expect(blobs.keys()).toHaveLength(1);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });
});

describe("staleness", () => {
  it("hides jobs from sources that stopped listing, unless asked", async () => {
    const run = await start(T + 1000);
    await ingest(run, [mapped("1")], "a".repeat(64), T + 1000);
    await finalize(db, run, fin(["1"]), T + 1000);
    const day = 86400;
    expect((await inspectJobs(db, { limit: 10 }, T + 1000 + 6 * day)).jobs).toHaveLength(1);
    expect((await inspectJobs(db, { limit: 10 }, T + 1000 + 15 * day)).jobs).toHaveLength(0);
    expect(
      (await inspectJobs(db, { limit: 10, includeStale: true }, T + 1000 + 15 * day)).jobs,
    ).toHaveLength(1);
    expect((await listSources(db, T + 1000 + 8 * day))[0]?.freshness).toBe("stale");
    expect((await listSources(db, T + 1000 + 15 * day))[0]?.freshness).toBe("hidden");
  });

  it("an incomplete listing still counts as listing, a failed one does not", async () => {
    const run = await start(T + 1000);
    await ingest(run, [mapped("1")], "a".repeat(64), T + 1000);
    await finalize(db, run, fin(["1"], { listingComplete: false }), T + 1000);
    const failed = await start(T + 2000);
    await finalize(db, failed, fin([], { listingComplete: false }), T + 2000 + 20 * 86400);
    expect((await listSources(db, T + 1000 + 5 * 86400))[0]?.freshness).toBe("fresh");
    expect((await listSources(db, T + 1000 + 20 * 86400))[0]?.freshness).toBe("hidden");
  });

  it("a complete run with unchanged postings (no facts sent) makes a stale source visible again", async () => {
    const day = 86400;
    const first = await start(T + 1000);
    await ingest(first, [mapped("1")], "a".repeat(64), T + 1000);
    await finalize(db, first, fin(["1"]), T + 1000);
    const later = T + 1000 + 20 * day;
    // Every posting is unchanged, so the runner calls finalize without applyJobs.
    const second = await start(later);
    await finalize(db, second, fin(["1"]), later);
    expect((await listSources(db, later))[0]?.freshness).toBe("fresh");
    expect((await inspectJobs(db, { limit: 10 }, later)).jobs).toHaveLength(1);
  });

  it("a partial run that listed postings advances the listing time", async () => {
    const day = 86400;
    const first = await start(T + 1000);
    await ingest(first, [mapped("1")], "a".repeat(64), T + 1000);
    await finalize(db, first, fin(["1"]), T + 1000);
    const later = T + 1000 + 20 * day;
    const partial = await start(later);
    await finalize(db, partial, fin(["1"], { listingComplete: false }), later);
    expect((await listSources(db, later))[0]?.freshness).toBe("fresh");
  });

  it("a failed run that listed nothing does not advance the listing time", async () => {
    const day = 86400;
    const first = await start(T + 1000);
    await finalize(db, first, fin(["1"]), T + 1000);
    const failed = T + 1000 + 20 * day;
    const run = await start(failed);
    await finalize(db, run, fin([], { listingComplete: false }), failed);
    expect((await listSources(db, failed))[0]?.freshness).toBe("hidden");
  });
});

describe("board health", () => {
  const health = async () => (await listSources(db)).find((s) => s.id === source.id);
  /** A run that fails its listing. `notFound` is the HTTP 404 signal from the runner. */
  const failed = async (now: number, notFound: boolean) => {
    const run = await start(now);
    return finalize(db, run, fin([], { listingComplete: false, boardNotFound: notFound }), now);
  };

  it("marks a board dead after consecutive 404 runs, and says so in the source row", async () => {
    await failed(T + 1000, true);
    await failed(T + 2000, true);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 2 });
    await failed(T + 3000, true);
    expect(await health()).toMatchObject({ status: "dead", consecutiveFailures: 3 });
  });

  it("a blocked run (not a 404) never advances the streak", async () => {
    await failed(T + 1000, true);
    await failed(T + 2000, true);
    await failed(T + 3000, false);
    await failed(T + 4000, false);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 2 });
  });

  it("reviveSources clears a dead board and its streak, and makes it due now", async () => {
    for (let i = 0; i < 3; i++) await failed(T + 1000 + i, true);
    expect(await health()).toMatchObject({ status: "dead", consecutiveFailures: 3 });

    expect(await reviveSources(db, [source.id, "greenhouse:nope"])).toEqual([source.id]);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 0 });
    const [row] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(row?.nextDueAt).toBe(0);

    // The streak really restarted: one more 404 is not dead.
    await failed(T + 5000, true);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 1 });
  });

  it("a failure that is not a 404 leaves the streak alone, so it neither resets nor marks dead", async () => {
    await failed(T + 1000, true);
    await failed(T + 2000, true);
    await failed(T + 3000, false);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 2 });
    await failed(T + 4000, true);
    expect(await health()).toMatchObject({ status: "dead", consecutiveFailures: 3 });
  });

  it("only a successful listing resets the streak", async () => {
    await failed(T + 1000, true);
    await failed(T + 2000, true);
    const run = await start(T + 3000);
    await finalize(db, run, fin(["1"], { listingComplete: false }), T + 3000);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 2 });
    await failed(T + 4000, true);
    expect(await health()).toMatchObject({ status: "dead", consecutiveFailures: 3 });
  });

  it("interleaved failures do not stop consecutive 404s from marking a board dead", async () => {
    await failed(T + 1000, true);
    await failed(T + 2000, false);
    await failed(T + 3000, true);
    await failed(T + 4000, false);
    await failed(T + 5000, true);
    expect(await health()).toMatchObject({ status: "dead", consecutiveFailures: 3 });
  });

  it("a complete listing revives a dead board", async () => {
    for (let i = 1; i <= 3; i++) await failed(T + i * 1000, true);
    expect(await health()).toMatchObject({ status: "dead" });
    const run = await start(T + 4000);
    await finalize(db, run, fin(["1"]), T + 4000);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 0 });
  });

  it("a complete run never counts as a 404 even if the flag is set", async () => {
    const run = await start(T + 1000);
    await finalize(db, run, fin(["1"], { boardNotFound: true }), T + 1000);
    expect(await health()).toMatchObject({ status: "active", consecutiveFailures: 0 });
  });

  it("counts each run once: finalize is idempotent", async () => {
    const run = await start(T + 1000);
    await finalize(db, run, fin([], { listingComplete: false, boardNotFound: true }), T + 1000);
    await finalize(db, run, fin([], { listingComplete: false, boardNotFound: true }), T + 1000);
    expect(await health()).toMatchObject({ consecutiveFailures: 1 });
  });
});

describe("getJob", () => {
  it("returns facts including rich detail", async () => {
    const run = await start();
    await ingest(run, [mapped("1", { extras: { team: "x" } })]);
    const { jobs } = await inspectJobs(db, { limit: 1 });
    const job = await getJob(db, jobs[0]!.id);
    expect(job?.facts).toMatchObject({ platform: "greenhouse", extras: { team: "x" } });
  });
});

describe("stuck runs", () => {
  it("releases a named board's run at once with stopped, keeps failureCount and is due now", async () => {
    const mine = await start(T + 1000);
    const other = "other-run";
    await startRun(
      db,
      {
        runId: other,
        runnerId: "r",
        collectorVersion: "t",
        startedAt: T + 1000,
        source: { ...source, id: "greenhouse:other", key: "other", company: "Other" },
      },
      T + 1000,
    );
    // A stop is the runner's doing: an existing failure back-off stays where it was.
    await db
      .update(schema.sources)
      .set({ failureCount: 2 })
      .where(eq(schema.sources.id, source.id));
    // Not past the lease, so the hourly reaper would not touch either run; the operator names one board.
    expect(await reapStaleRuns(db, T + 1100)).toBe(0);
    expect(
      await reapStaleRuns(db, T + 1100, {
        sources: [source.id],
        leaseSeconds: 0,
        released: true,
      }),
    ).toBe(1);
    const [row] = await db.select().from(schema.runs).where(eq(schema.runs.id, mine));
    expect(row).toMatchObject({ status: "partial", closed: null });
    expect(row?.issues).toEqual([
      { code: "stopped", message: "Collector process stopped before finalize" },
    ]);
    const [board] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(board).toMatchObject({
      failureCount: 2,
      lastStatus: "partial",
      status: "active",
      nextDueAt: T + 1100,
    });
    const [still] = await db.select().from(schema.runs).where(eq(schema.runs.id, other));
    expect(still?.status).toBe("running");
  });

  it("marks a run left running past the lease as partial, and closes nothing", async () => {
    const first = await start(T + 1000);
    await ingest(first, [mapped("1"), mapped("2")]);
    await finalize(db, first, fin(["1", "2"]), T + 1000);
    // The collector is killed after listing: the run never finalizes.
    const stuck = await start(T + 2000);
    expect(await reapStaleRuns(db, T + 2000 + 60)).toBe(0);
    expect(await reapStaleRuns(db, T + 2000 + 3 * 3600)).toBe(1);

    const [row] = await db.select().from(schema.runs).where(eq(schema.runs.id, stuck));
    expect(row).toMatchObject({ status: "partial", closed: null });
    expect(row?.issues).toEqual([
      { code: "stopped", message: "Collector process stopped before finalize" },
    ]);
    const open = await db.select().from(schema.jobs);
    expect(open.map((j) => [j.closedAt, j.absentRuns])).toEqual([
      [null, 0],
      [null, 0],
    ]);
  });

  it("a beating run keeps its lease and the board; a silent one is reaped after the lease", async () => {
    const run = await start(T);
    // Beats every 25 minutes keep a three-hour run alive and its board busy.
    let last = T;
    for (let at = T + 1500; at <= T + 3 * 3600; at += 1500) {
      expect(await heartbeatRuns(db, [run], at)).toEqual([]);
      expect(await reapStaleRuns(db, at + 60)).toBe(0);
      last = at;
    }
    await expect(
      startRun(
        db,
        { runId: "rival", source, runnerId: "t", collectorVersion: "t", startedAt: last },
        last,
      ),
    ).rejects.toMatchObject({ status: 409 });
    // Silent for the lease (30 minutes): reaped, and the board is free again.
    expect(await reapStaleRuns(db, last + 1799)).toBe(0);
    expect(await reapStaleRuns(db, last + 1801)).toBe(1);
    expect(await heartbeatRuns(db, [run], last + 1900)).toEqual([run]);
  });

  it("one heartbeat renews every run a collector holds and names the ones it lost", async () => {
    const mine = await start(T);
    const other = runOf(T);
    await startRun(db, { ...other, source: { ...source, id: "greenhouse:b", key: "b" } }, T);
    await finalize(db, mine, fin([], { listingComplete: false }), T + 10);
    expect(await heartbeatRuns(db, [mine, other.runId, "never-started"], T + 600)).toEqual([
      mine,
      "never-started",
    ]);
    const rows = await db.select().from(schema.runs);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.heartbeatAt]))).toEqual({
      [mine]: T,
      [other.runId]: T + 600,
    });
  });

  it("a lapsed run is not renewed before the reaper reaches it, so a rival start keeps the board", async () => {
    const run = await start(T);
    // Silent past the lease, not yet reaped: another collector may start the board.
    const rival = runOf(T + 1801);
    await startRun(db, { ...rival, runId: "rival" }, T + 1801);
    expect(await heartbeatRuns(db, [run], T + 1802)).toEqual([run]);
    const rows = await db.select().from(schema.runs);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.heartbeatAt]))).toEqual({
      [run]: T,
      rival: T + 1801,
    });
  });

  it("a run is reaped after the absolute maximum even while it keeps beating", async () => {
    const run = await start(T);
    for (let at = T + 1500; at < T + 8 * 3600; at += 1500) await heartbeatRuns(db, [run], at);
    expect(await reapStaleRuns(db, T + 8 * 3600 - 1)).toBe(0);
    expect(await reapStaleRuns(db, T + 8 * 3600)).toBe(1);
  });

  it("a reaped run counts as a failed run: failure_count grows and the board backs off", async () => {
    const first = await start(T + 1000);
    await ingest(first, [mapped("1")]);
    await finalize(db, first, fin(["1"]), T + 1000);
    const reapAt = T + 2000 + 3 * 3600;
    const stuck = await start(T + 2000);
    await reapStaleRuns(db, reapAt);
    const [row] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(row).toMatchObject({
      failureCount: 1,
      lastStatus: "partial",
      consecutiveFailures: 0,
      status: "active",
      nextDueAt: nextDueAt({
        tier: row!.tier,
        outcome: "partial",
        finishedAt: reapAt,
        failures: 1,
        neverListed: false,
      }),
    });
    expect(row!.nextDueAt).toBeGreaterThan(reapAt);
    // A second reaped run deepens the back-off; reaping again does not double count the first.
    await reapStaleRuns(db, reapAt + 1);
    const again = await start(reapAt + 10);
    await reapStaleRuns(db, reapAt + 10 + 3 * 3600);
    const [after] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(after!.failureCount).toBe(2);
    expect(after!.nextDueAt).toBe(
      nextDueAt({
        tier: after!.tier,
        outcome: "partial",
        finishedAt: reapAt + 10 + 3 * 3600,
        failures: 2,
        neverListed: false,
      }),
    );
    // Closed nothing, and the late finalize of the reaped run does not count again.
    await finalize(db, stuck, fin([], { listingComplete: false }), reapAt + 20);
    await finalize(db, again, fin([], { listingComplete: false }), reapAt + 20);
    const [last] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(last!.failureCount).toBe(2);
    expect((await db.select().from(schema.jobs)).map((j) => j.closedAt)).toEqual([null]);
  });

  it("reaping an older run leaves the board health a newer finished run wrote", async () => {
    const a = await start(T + 1000); // run A's collector dies
    const b = await start(T + 1000 + 2 * 3600); // lease lapsed, board claimed again
    await ingest(b, [mapped("1")]);
    await finalize(db, b, fin(["1"]), T + 1000 + 2 * 3600 + 10);
    const [before] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(before).toMatchObject({ failureCount: 0, lastStatus: "complete" });
    expect(await reapStaleRuns(db, T + 1000 + 3 * 3600)).toBe(1);
    const [runA] = await db.select().from(schema.runs).where(eq(schema.runs.id, a));
    expect(runA!.status).toBe("partial");
    const [after] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(after).toMatchObject({
      failureCount: 0,
      lastStatus: before!.lastStatus,
      nextDueAt: before!.nextDueAt,
    });
  });

  it("a dead board keeps its dead interval when its run is reaped", async () => {
    const reapAt = T + 2000 + 3 * 3600;
    await start(T + 2000);
    await db.update(schema.sources).set({ status: "dead" }).where(eq(schema.sources.id, source.id));
    await reapStaleRuns(db, reapAt);
    const [row] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(row!.nextDueAt).toBe(
      nextDueAt({
        tier: row!.tier,
        outcome: "dead",
        finishedAt: reapAt,
        failures: 1,
        neverListed: row!.lastListedAt == null,
      }),
    );
    expect(row!.nextDueAt).toBeGreaterThan(
      nextDueAt({
        tier: row!.tier,
        outcome: "partial",
        finishedAt: reapAt,
        failures: 1,
        neverListed: row!.lastListedAt == null,
      }),
    );
  });

  it("a released abandon leaves a dead board's status, failureCount and dead interval alone", async () => {
    await start(T + 2000);
    await db
      .update(schema.sources)
      .set({ status: "dead", failureCount: 3 })
      .where(eq(schema.sources.id, source.id));
    const releaseAt = T + 2100;
    expect(
      await reapStaleRuns(db, releaseAt, {
        sources: [source.id],
        leaseSeconds: 0,
        released: true,
      }),
    ).toBe(1);
    const [row] = await db.select().from(schema.sources).where(eq(schema.sources.id, source.id));
    expect(row).toMatchObject({ status: "dead", failureCount: 3, lastStatus: "partial" });
    expect(row!.nextDueAt).toBe(
      nextDueAt({
        tier: row!.tier,
        outcome: "dead",
        finishedAt: releaseAt,
        failures: 3,
        neverListed: row!.lastListedAt == null,
      }),
    );
  });

  it("a late finalize from a reaped collector cannot close jobs", async () => {
    const first = await start(T + 1000);
    await ingest(first, [mapped("1")]);
    await finalize(db, first, fin(["1"]), T + 1000);
    const late = await start(T + 2000);
    await reapStaleRuns(db, T + 2000 + 3 * 3600);
    // The zombie collector reports an authoritatively empty listing after it was reaped.
    const result = await finalize(
      db,
      late,
      fin([], { emptyIsAuthoritative: true }),
      T + 2000 + 3 * 3600 + 1,
    );
    expect(result).toMatchObject({ status: "partial", closureApplied: false, closed: 0 });
    const open = await db.select().from(schema.jobs);
    expect(open.map((j) => j.closedAt)).toEqual([null]);
  });
});
