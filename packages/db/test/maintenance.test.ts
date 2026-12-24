import { prepareJob } from "@tallo/catalog";
import type { SourceConfig } from "@tallo/contracts";
import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyJobs,
  BlobGcError,
  claimDue,
  claimSources,
  drainBlobGc,
  enqueueBlobGc,
  finalize,
  jdKey,
  jsonIds,
  memoryBlobs,
  purgeClosed,
  purgeClosedPage,
  rawKey,
  reapStaleRuns,
  registerSources,
  retireSources,
  reviveSources,
  schema,
  startRun,
  sweepJdOrphans,
  sweepRawOrphans,
  sweepScratch,
} from "../src/index.ts";
import { inspectJobs, queryPlan, testDb } from "../src/testing.ts";

const NOW = 2_000_000_000;
const HOUR = 3600;
const DAY = 86400;
const hash = (c: string) => c.repeat(64);
let db: ReturnType<typeof testDb>;
let blobs: ReturnType<typeof memoryBlobs>;
let clock = NOW;

beforeEach(() => {
  db = testDb();
  clock = NOW;
  blobs = memoryBlobs(() => clock);
});

async function job(over: Partial<typeof schema.jobs.$inferInsert> = {}): Promise<number> {
  const n = Math.floor(Math.random() * 1_000_000);
  const [inserted] = await db
    .insert(schema.jobs)
    .values({
      sourceId: "greenhouse:acme",
      postingId: `p-${n}-${Date.now()}`,
      company: "Acme",
      companySlug: "acme",
      title: `Engineer ${n}`,
      excerpt: "",
      jdHash: hash("a"),
      jdBytes: 1,
      sourceHash: hash("b"),
      facts: {},
      sortAt: NOW,
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...over,
    })
    .returning({ id: schema.jobs.id });
  return inserted!.id;
}

async function run(id: string, status: "running" | "complete" | "partial" = "complete") {
  await db.insert(schema.runs).values({
    id,
    sourceId: "greenhouse:acme",
    runnerId: "mac",
    collectorVersion: "t",
    startedAt: NOW - 100,
    status,
  });
}

describe("maintenance query plans", () => {
  it("closed backlog counts and description reference checks seek indexes", async () => {
    const closed = (
      await queryPlan(
        db,
        db
          .select({ count: sql<number>`count(*)` })
          .from(schema.jobs)
          .where(and(isNotNull(schema.jobs.closedAt), lt(schema.jobs.closedAt, NOW))),
      )
    ).join("\n");
    expect(closed).toContain("jobs_closed_idx");
    expect(closed).not.toMatch(/SCAN jobs(?! USING)/);
    const hashes = (
      await queryPlan(
        db,
        db
          .selectDistinct({ hash: schema.jobs.jdHash })
          .from(schema.jobs)
          .where(sql`${schema.jobs.jdHash} IN ${jsonIds([hash("a")])}`),
      )
    ).join("\n");
    expect(hashes).toContain("jobs_jd_hash_idx");
    expect(hashes).not.toMatch(/SCAN jobs(?! USING)/);
  });
});

describe("purgeClosed", () => {
  it("deletes a bounded batch and queues each distinct hash with json_each", async () => {
    for (let i = 0; i < 4; i++)
      await job({ postingId: `closed-${i}`, closedAt: NOW - 60 * DAY, jdHash: hash("a") });
    await job({ postingId: "closed-other", closedAt: NOW - 60 * DAY, jdHash: hash("c") });
    await job({ postingId: "recent", closedAt: NOW - 10 * DAY, jdHash: hash("d") });
    await job({ postingId: "open", closedAt: null, jdHash: hash("e") });

    // Three of four shared-hash rows: the fourth still references hash("a"), so nothing is queued.
    expect(await purgeClosed(db, 30, NOW, 3)).toBe(3);
    expect(await db.select().from(schema.jobs)).toHaveLength(4);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);

    expect(await purgeClosed(db, 30, NOW, 10)).toBe(2);
    const queued = (await db.select().from(schema.blobGc)).map((r) => r.hash).sort();
    expect(queued).toEqual([hash("a"), hash("c")].sort());
    expect(queued.every((h) => h !== hash("e"))).toBe(true);
  });

  it("skips hashes another job still references", async () => {
    const shared = hash("9");
    await job({ postingId: "closed", closedAt: NOW - 60 * DAY, jdHash: shared });
    await job({ postingId: "open", closedAt: null, jdHash: shared });
    expect(await purgeClosed(db, 30, NOW, 10)).toBe(1);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });

  it("purges more than one 1,000-job D1 batch in a call and reports actual deletes", async () => {
    for (let i = 0; i < 1005; i++)
      await job({
        postingId: `bulk-${i}`,
        closedAt: NOW - 60 * DAY,
        jdHash: `${String(i).padStart(64, "0")}`,
      });
    const result = await purgeClosedPage(db, { now: NOW, limit: 5000 });
    expect(result.jobs).toBe(1005);
    expect(result.bytes).toBe(1005);
    expect(await db.select().from(schema.jobs)).toHaveLength(0);
    expect(await db.select().from(schema.blobGc)).toHaveLength(1005);
  });

  it("does not delete a row that reopened before the delete batch", async () => {
    await job({ postingId: "reopen", closedAt: NOW - 60 * DAY, jdHash: hash("f") });
    // Simulate the concurrent reopen landing just before purge's delete batch.
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: Parameters<typeof db.batch>[0]) => {
            await target
              .update(schema.jobs)
              .set({ closedAt: null })
              .where(eq(schema.jobs.postingId, "reopen"));
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof db;
    const result = await purgeClosedPage(racing, { now: NOW, limit: 10 });
    expect(result).toMatchObject({ jobs: 0, bytes: 0 });
    const rows = await db.select().from(schema.jobs);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.closedAt).toBeNull();
  });
});

describe("blob GC", () => {
  it("waits an hour, skips referenced hashes, and deletes the rest", async () => {
    const used = hash("1");
    const orphan = hash("2");
    await job({ jdHash: used });
    await blobs.put(jdKey(used), new Uint8Array(10));
    await blobs.put(jdKey(orphan), new Uint8Array(4));
    await db.insert(schema.blobGc).values([
      { hash: used, queuedAt: NOW },
      { hash: orphan, queuedAt: NOW },
    ]);

    expect(await drainBlobGc(db, blobs, NOW + HOUR - 1)).toMatchObject({ selected: 0 });
    const result = await drainBlobGc(db, blobs, NOW + HOUR + 1);
    expect(result).toMatchObject({ selected: 2, referenced: 1, deleted: 1, restored: 0 });
    expect(result.bytes).toBe(4);
    expect(await blobs.has(jdKey(used))).toBe(true);
    expect(await blobs.has(jdKey(orphan))).toBe(false);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });

  it("dryRun reports without deleting blobs or queue rows", async () => {
    const orphan = hash("3");
    await blobs.put(jdKey(orphan), new Uint8Array(4));
    await db.insert(schema.blobGc).values({ hash: orphan, queuedAt: NOW - 2 * HOUR });
    const result = await drainBlobGc(db, blobs, NOW, { dryRun: true });
    expect(result).toMatchObject({ dryRun: true, selected: 1, deleted: 0 });
    expect(await blobs.has(jdKey(orphan))).toBe(true);
    expect(await db.select().from(schema.blobGc)).toHaveLength(1);
  });

  it("restores bytes when a concurrent ingest starts referencing the hash during delete", async () => {
    const reused = hash("4");
    await blobs.put(jdKey(reused), new Uint8Array([1, 2, 3]));
    await db.insert(schema.blobGc).values({ hash: reused, queuedAt: NOW - 2 * HOUR });
    const realDeleteMany = blobs.deleteMany;
    blobs.deleteMany = async (keys) => {
      await realDeleteMany(keys);
      await job({ jdHash: reused, postingId: "concurrent-reuse" });
    };
    const result = await drainBlobGc(db, blobs, NOW);
    expect(result).toMatchObject({ deleted: 0, restored: 1 });
    expect(await blobs.has(jdKey(reused))).toBe(true);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });

  it("keeps the chunk's queue rows and throws BlobGcError when a restore fails after deleteMany", async () => {
    const reused = hash("5");
    await blobs.put(jdKey(reused), new Uint8Array([1, 2, 3]));
    await db.insert(schema.blobGc).values({ hash: reused, queuedAt: NOW - 2 * HOUR });
    const realDeleteMany = blobs.deleteMany;
    blobs.deleteMany = async (keys) => {
      await realDeleteMany(keys);
      await job({ jdHash: reused, postingId: "raced-before-crash" });
    };
    blobs.put = async () => {
      throw new Error("R2 put failed");
    };
    await expect(drainBlobGc(db, blobs, NOW)).rejects.toBeInstanceOf(BlobGcError);
    expect((await db.select().from(schema.blobGc)).map((r) => r.hash)).toEqual([reused]);
  });

  it("repairs a referenced-missing hash so the next ingest re-uploads it", async () => {
    const source: SourceConfig = {
      id: "greenhouse:acme",
      platform: "greenhouse",
      key: "acme",
      company: "Acme",
      params: {},
    };
    const prepared = await prepareJob(
      {
        postingId: "p1",
        title: "Software Engineer",
        description: "Build things.",
        locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
        compensation: [],
        experience: [],
        extras: {},
      },
      source,
      hash("c"),
    );
    const runId = "run-repair-1";
    await startRun(
      db,
      { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: NOW },
      NOW,
    );
    await blobs.put(jdKey(prepared.facts.jdHash), prepared.jd);
    expect(await applyJobs(db, blobs, runId, [prepared.facts], NOW)).toMatchObject({
      applied: 1,
    });
    // Simulate a lost blob with a ready queue row while the job still references it.
    await blobs.delete(jdKey(prepared.facts.jdHash));
    await db
      .insert(schema.blobGc)
      .values({ hash: prepared.facts.jdHash, queuedAt: NOW - 2 * HOUR });
    const loud = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await drainBlobGc(db, blobs, NOW);
      expect(result).toMatchObject({ selected: 1, repaired: 1, deleted: 0 });
      expect(loud).toHaveBeenCalled();
    } finally {
      loud.mockRestore();
    }
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.postingId, "p1"));
    expect(row?.sourceHash).toBe("");
    // The repaired hash stays queued with a refreshed grace window, not dropped.
    expect(await db.select().from(schema.blobGc)).toEqual([
      { hash: prepared.facts.jdHash, queuedAt: NOW },
    ]);

    // Next ingest treats the marked row as needing its description checked/re-uploaded.
    const next = await applyJobs(db, blobs, runId, [prepared.facts], NOW + 1);
    expect(next).toMatchObject({ applied: 0, missingBlobs: [prepared.facts.jdHash] });
    await blobs.put(jdKey(prepared.facts.jdHash), prepared.jd);
    const fixed = await applyJobs(db, blobs, runId, [prepared.facts], NOW + 2);
    expect(fixed).toMatchObject({ applied: 1, missingBlobs: [] });

    // A later drain now sees the hash referenced AND present, and drops the queue row.
    const confirmed = await drainBlobGc(db, blobs, NOW + 2 * HOUR + 1);
    expect(confirmed).toMatchObject({ selected: 1, referenced: 1, repaired: 0, deleted: 0 });
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });

  it("re-repairs a hash when an in-flight changed-row applyJobs overwrites the repair", async () => {
    const source: SourceConfig = {
      id: "greenhouse:acme",
      platform: "greenhouse",
      key: "acme",
      company: "Acme",
      params: {},
    };
    const base = {
      postingId: "p1",
      description: "Build things.",
      locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
      compensation: [],
      experience: [],
      extras: {},
    };
    const oldJob = await prepareJob({ ...base, title: "Engineer" }, source, hash("d"));
    const newJob = await prepareJob({ ...base, title: "Senior Engineer" }, source, hash("e"));
    expect(newJob.facts.jdHash).toBe(oldJob.facts.jdHash);
    const runId = "run-repair-race";
    await startRun(
      db,
      { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: NOW },
      NOW,
    );
    await blobs.put(jdKey(oldJob.facts.jdHash), oldJob.jd);
    expect(await applyJobs(db, blobs, runId, [oldJob.facts], NOW)).toMatchObject({ applied: 1 });
    await db.insert(schema.blobGc).values({ hash: oldJob.facts.jdHash, queuedAt: NOW - 2 * HOUR });

    // Inside applyJobs' batch: the blob vanishes and an hourly drain repairs source_hash; then the
    // batch commits the changed title with the same jd_hash and overwrites source_hash again.
    let injected = false;
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === "batch" && !injected) {
          return async (statements: Parameters<typeof db.batch>[0]) => {
            injected = true;
            await blobs.delete(jdKey(oldJob.facts.jdHash));
            await drainBlobGc(target, blobs, NOW);
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof db;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    let applied: Awaited<ReturnType<typeof applyJobs>>;
    try {
      applied = await applyJobs(racing, blobs, runId, [newJob.facts], NOW);
    } finally {
      quiet.mockRestore();
    }
    expect(applied).toMatchObject({ applied: 1, missingBlobs: [] });
    const [overwritten] = await db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.postingId, "p1"));
    expect(overwritten).toMatchObject({
      title: "Senior Engineer",
      sourceHash: newJob.facts.sourceHash,
    });
    expect(await blobs.has(jdKey(oldJob.facts.jdHash))).toBe(false);
    expect(await db.select().from(schema.blobGc)).toEqual([
      { hash: oldJob.facts.jdHash, queuedAt: NOW },
    ]);

    // The next hour detects the overwritten repair and repairs it again.
    const again = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const repaired = await drainBlobGc(db, blobs, NOW + HOUR + 1);
      expect(repaired).toMatchObject({ selected: 1, repaired: 1, deleted: 0 });
    } finally {
      again.mockRestore();
    }
    const [repairedRow] = await db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.postingId, "p1"));
    expect(repairedRow?.sourceHash).toBe("");
    expect(await db.select().from(schema.blobGc)).toEqual([
      { hash: oldJob.facts.jdHash, queuedAt: NOW + HOUR + 1 },
    ]);

    // Next ingest reports missing, re-uploads, applies; the following drain confirms and drops it.
    const missing = await applyJobs(db, blobs, runId, [newJob.facts], NOW + HOUR + 2);
    expect(missing).toMatchObject({ applied: 0, missingBlobs: [newJob.facts.jdHash] });
    await blobs.put(jdKey(newJob.facts.jdHash), newJob.jd);
    const fixed = await applyJobs(db, blobs, runId, [newJob.facts], NOW + HOUR + 3);
    expect(fixed).toMatchObject({ applied: 1, missingBlobs: [] });
    const confirmed = await drainBlobGc(db, blobs, NOW + 2 * HOUR + 2);
    expect(confirmed).toMatchObject({ selected: 1, referenced: 1, repaired: 0, deleted: 0 });
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });

  it("refreshes queued_at when the same hash is queued again", async () => {
    await enqueueBlobGc(db, [hash("d")], NOW);
    await enqueueBlobGc(db, [hash("d")], NOW + 100);
    expect(await db.select().from(schema.blobGc)).toEqual([
      { hash: hash("d"), queuedAt: NOW + 100 },
    ]);
  });
});

describe("retiring source state", () => {
  const source: SourceConfig = {
    id: "greenhouse:aging",
    platform: "greenhouse",
    key: "aging",
    company: "Aging Co",
    params: {},
  };
  async function seedRetiring(over: Partial<typeof schema.sources.$inferInsert> = {}) {
    await db.insert(schema.sources).values({
      id: source.id,
      platform: source.platform,
      key: source.key,
      company: source.company,
      companySlug: "aging-co",
      params: {},
      status: "retiring",
      ...over,
    });
  }
  const sourceRow = async () =>
    (await db.select().from(schema.sources).where(eq(schema.sources.id, source.id)))[0];

  it("claimDue and claimSources skip retiring boards", async () => {
    await seedRetiring({ nextDueAt: 0 });
    expect(await claimDue(db, NOW, 10)).toEqual([]);
    expect(await claimSources(db, [source.id], NOW)).toEqual([]);
  });

  it("hides a retiring source's remaining jobs from search immediately", async () => {
    await seedRetiring({ lastListedAt: NOW });
    await job({ sourceId: source.id, postingId: "hidden-now", jdHash: hash("a") });
    expect((await inspectJobs(db, { limit: 10 }, NOW)).jobs).toHaveLength(0);
  });

  it("startRun refuses a retiring source", async () => {
    await seedRetiring();
    await expect(
      startRun(
        db,
        {
          runId: "run-retire-refuse",
          source,
          runnerId: "mac",
          collectorVersion: "t",
          startedAt: NOW,
        },
        NOW,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("reviveSources skips retiring boards", async () => {
    await seedRetiring({ consecutiveFailures: 3, failureCount: 2 });
    expect(await reviveSources(db, [source.id])).toEqual([]);
    expect(await sourceRow()).toMatchObject({
      status: "retiring",
      consecutiveFailures: 3,
      failureCount: 2,
    });
  });

  it("registerSources skips retiring ids (and hot) while registering the rest", async () => {
    await seedRetiring();
    const active: SourceConfig = {
      id: "greenhouse:next",
      platform: "greenhouse",
      key: "next",
      company: "Next Co",
      params: {},
    };
    expect(await registerSources(db, [source, active], new Set([source.id, active.id]))).toEqual({
      registered: 1,
      skippedRetiring: [source.id],
    });
    expect(await sourceRow()).toMatchObject({ status: "retiring", tier: "rare" });
    const [activeRow] = await db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.id, active.id));
    expect(activeRow).toMatchObject({ status: "active", tier: "hot" });
  });

  it("finalize never changes a retiring source's status or due time", async () => {
    await seedRetiring({ status: "active", nextDueAt: 0 });
    const runId = "run-finalize-retiring";
    await startRun(
      db,
      { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: NOW },
      NOW,
    );
    await db
      .update(schema.sources)
      .set({ status: "retiring", nextDueAt: NOW + 12345 })
      .where(eq(schema.sources.id, source.id));
    const result = await finalize(
      db,
      runId,
      {
        seenIds: [],
        listingComplete: true,
        detailsComplete: true,
        emptyIsAuthoritative: true,
        requests: 1,
        finishedAt: NOW + 1,
        rawKey: null,
        issues: [],
      },
      NOW + 1,
    );
    expect(result.status).toBe("complete");
    expect(await sourceRow()).toMatchObject({ status: "retiring", nextDueAt: NOW + 12345 });
  });

  it("retireSources pages a retiring source regardless of cap and removes history on the final page", async () => {
    await seedRetiring();
    await job({ sourceId: source.id, postingId: "r1", jdHash: hash("a") });
    await job({ sourceId: source.id, postingId: "r2", jdHash: hash("b") });
    const pack = rawKey(source.id, "run-old");
    await db.insert(schema.runs).values({
      id: "run-old",
      sourceId: source.id,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: NOW - 10,
      status: "complete",
      rawKey: pack,
    });
    await blobs.put(pack, new Uint8Array([1]));

    const dry = await retireSources(db, [source.id], { dryRun: true, now: NOW });
    expect(dry).toMatchObject({
      sources: [source.id],
      jobs: 2,
      rawKeys: [pack],
      done: false,
      remaining: 2,
    });
    expect((await sourceRow())?.status).toBe("retiring");

    const result = await retireSources(db, [source.id], { now: NOW, blobs });
    expect(result).toMatchObject({
      sources: [source.id],
      jobs: 2,
      rawKeys: [pack],
      done: true,
      remaining: 0,
    });
    expect(await sourceRow()).toBeUndefined();
    expect(await db.select().from(schema.runs)).toHaveLength(0);
    expect(await blobs.has(pack)).toBe(false);
  });
});

describe("source retirement queues orphan descriptions", () => {
  const old = {
    id: "greenhouse:old",
    platform: "greenhouse",
    key: "old",
    company: "Old",
    companySlug: "old",
    params: {},
  };
  const keep = {
    id: "greenhouse:keep",
    platform: "greenhouse",
    key: "keep",
    company: "Keep",
    companySlug: "keep",
    params: {},
  };
  async function seed() {
    await db.insert(schema.sources).values([old, keep]);
    await job({ sourceId: old.id, postingId: "old-1", jdHash: hash("a") });
    await job({ sourceId: old.id, postingId: "old-2", jdHash: hash("b") });
    await job({ sourceId: keep.id, postingId: "keep-1", jdHash: hash("b") });
  }

  it("dryRun does not queue, real retirement queues only unreferenced hashes", async () => {
    await seed();
    await retireSources(db, [old.id], { dryRun: true, now: NOW });
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
    const result = await retireSources(db, [old.id], { dryRun: false, now: NOW });
    expect(result.orphanJdHashes).toEqual([hash("a")]);
    const queued = await db.select().from(schema.blobGc);
    expect(queued).toEqual([{ hash: hash("a"), queuedAt: NOW }]);
  });
});

describe("scratch GC", () => {
  it("deletes old objects of non-running or missing runs, skipping fresh and running", async () => {
    clock = NOW - 48 * HOUR;
    await run("run-done", "complete");
    await run("run-live", "running");
    await blobs.put("work/run-done/plan.json", new Uint8Array(1));
    await blobs.put("work/run-done/raw-0.ndjson.gz", new Uint8Array(2));
    await blobs.put("work/run-missing/plan.json", new Uint8Array(3));
    await blobs.put("work/run-live/plan.json", new Uint8Array(4));
    clock = NOW;
    await blobs.put("work/run-fresh/plan.json", new Uint8Array(5));

    const result = await sweepScratch(db, blobs, NOW);
    expect(result).toMatchObject({ seen: 5, eligible: 3, deleted: 3, nextCursor: null });
    expect(blobs.keys().sort()).toEqual(["work/run-fresh/plan.json", "work/run-live/plan.json"]);
    expect(await db.select().from(schema.scratchState)).toHaveLength(0);
  });

  it("keeps a cursor across bounded pages and clears it when the listing ends", async () => {
    clock = NOW - 48 * HOUR;
    for (const id of ["run-a", "run-b", "run-c"]) {
      await run(id, "complete");
      await blobs.put(`work/${id}/plan.json`, new Uint8Array(1));
    }
    let result = await sweepScratch(db, blobs, NOW, { pages: 1, pageSize: 1 });
    expect(result.seen).toBe(1);
    expect(result.nextCursor).not.toBeNull();
    expect(await db.select().from(schema.scratchState)).toHaveLength(1);
    for (let i = 0; i < 2 && result.nextCursor !== null; i++)
      result = await sweepScratch(db, blobs, NOW, { pages: 1, pageSize: 1 });
    expect(result.nextCursor).toBeNull();
    expect(await db.select().from(schema.scratchState)).toHaveLength(0);
    expect(blobs.keys()).toEqual([]);
  });

  it("reaping a stale run leaves its scratch for the scratch GC", async () => {
    await db.insert(schema.sources).values({
      id: "greenhouse:acme",
      platform: "greenhouse",
      key: "acme",
      company: "Acme",
      companySlug: "acme",
      params: {},
    });
    await db.insert(schema.runs).values({
      id: "run-stuck",
      sourceId: "greenhouse:acme",
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: NOW - 3 * HOUR,
      status: "running",
    });
    await blobs.put("work/run-stuck/plan.json", new Uint8Array(1));
    expect(await reapStaleRuns(db, NOW)).toBe(1);
    expect(await blobs.has("work/run-stuck/plan.json")).toBe(true);
  });

  it("dryRun deletes nothing and leaves the stored cursor alone", async () => {
    clock = NOW - 48 * HOUR;
    await run("run-a", "complete");
    await run("run-b", "complete");
    await blobs.put("work/run-a/plan.json", new Uint8Array(1));
    await blobs.put("work/run-b/plan.json", new Uint8Array(1));
    const result = await sweepScratch(db, blobs, NOW, { dryRun: true, pages: 1, pageSize: 1 });
    expect(result).toMatchObject({ dryRun: true, eligible: 1, deleted: 0 });
    expect(blobs.keys()).toHaveLength(2);
    expect(await db.select().from(schema.scratchState)).toHaveLength(0);
  });
});

describe("orphan sweeps", () => {
  it("jd sweep queues unreferenced objects only, and dryRun queues nothing", async () => {
    const referenced = hash("7");
    const orphan = hash("8");
    await job({ jdHash: referenced });
    await blobs.put(jdKey(referenced), new Uint8Array(10));
    await blobs.put(jdKey(orphan), new Uint8Array(5));

    const dry = await sweepJdOrphans(db, blobs, NOW, { dryRun: true, limit: 100 });
    expect(dry).toMatchObject({
      dryRun: true,
      counts: { seen: 2, referenced: 1, orphans: 1, queued: 0 },
      bytes: 5,
      nextCursor: null,
    });
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);

    const real = await sweepJdOrphans(db, blobs, NOW, { dryRun: false, limit: 100 });
    expect(real.counts).toMatchObject({ orphans: 1, queued: 1 });
    expect(await db.select().from(schema.blobGc)).toEqual([{ hash: orphan, queuedAt: NOW }]);
    expect(blobs.keys().sort()).toEqual([jdKey(orphan), jdKey(referenced)].sort());
  });

  it("raw sweep deletes only old unreferenced objects", async () => {
    clock = NOW - 8 * DAY;
    const oldOrphan = rawKey("greenhouse:acme", "run-orphan");
    const oldReferenced = rawKey("greenhouse:acme", "run-ref");
    await blobs.put(oldOrphan, new Uint8Array(3));
    await blobs.put(oldReferenced, new Uint8Array(2));
    await db.insert(schema.runs).values({
      id: "run-ref",
      sourceId: "greenhouse:acme",
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: NOW - 8 * DAY,
      status: "complete",
      rawKey: oldReferenced,
    });
    clock = NOW;
    const fresh = rawKey("greenhouse:acme", "run-fresh");
    await blobs.put(fresh, new Uint8Array(1));

    const dry = await sweepRawOrphans(db, blobs, NOW, { dryRun: true, limit: 100 });
    expect(dry).toMatchObject({
      counts: { seen: 3, old: 2, referenced: 1, orphans: 1, deleted: 0 },
      bytes: 3,
    });
    expect(blobs.keys()).toHaveLength(3);

    const real = await sweepRawOrphans(db, blobs, NOW, { dryRun: false, limit: 100 });
    expect(real.counts).toMatchObject({ orphans: 1, deleted: 1 });
    expect(blobs.keys().sort()).toEqual([fresh, oldReferenced].sort());
  });
});
