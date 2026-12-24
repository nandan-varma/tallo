import { RETIRE_MAX_ROWS } from "@tallo/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimDue,
  jdKey,
  memoryBlobs,
  rawKey,
  rebuildDuplicates,
  retireSources,
  schema,
} from "../src/index.ts";
import { getJob, inspectJobs, testDb } from "../src/testing.ts";

const NOW = 2_000_000_000;
const OLD = "greenhouse:old";
const KEEP = "greenhouse:keep";
const h = (c: string) => c.repeat(64);
const SHARED = h("a");
const UNIQUE = h("b");
const KEPT = h("c");
const KEY_GROUP = h("1");
const KEY_SHARED_OLD = h("2");
const KEY_SHARED_KEEP = h("3");
const KEY_UNIQUE_OLD = h("4");

let db: ReturnType<typeof testDb>;
let blobs: ReturnType<typeof memoryBlobs>;
let n = 0;

beforeEach(() => {
  db = testDb();
  blobs = memoryBlobs();
  n = 0;
});

async function seedSources() {
  await db.insert(schema.sources).values([
    {
      id: OLD,
      platform: "greenhouse",
      key: "old",
      company: "Old Co",
      companySlug: "old-co",
      params: {},
      lastListedAt: NOW,
    },
    {
      id: KEEP,
      platform: "greenhouse",
      key: "keep",
      company: "Keep Co",
      companySlug: "keep-co",
      params: {},
      lastListedAt: NOW,
    },
  ]);
}

/** One open row; the caller names its dedupe group and description. */
async function row(
  sourceId: string,
  over: Partial<typeof schema.jobs.$inferInsert> = {},
): Promise<number> {
  n++;
  const [inserted] = await db
    .insert(schema.jobs)
    .values({
      sourceId,
      postingId: `p${n}`,
      company: "Company",
      companySlug: "company",
      title: `Job ${n}`,
      excerpt: "x",
      jdHash: KEPT,
      jdBytes: 1,
      sourceHash: h("d"),
      facts: {},
      sortAt: NOW - n,
      firstSeenAt: NOW - 1000,
      updatedAt: NOW - 1000,
      ...over,
    })
    .returning({ id: schema.jobs.id });
  return inserted!.id;
}

async function addRun(
  id: string,
  sourceId: string,
  startedAt: number,
  rawKey: string | null,
  status: "running" | "complete" = "complete",
) {
  await db.insert(schema.runs).values({
    id,
    sourceId,
    runnerId: "mac",
    collectorVersion: "t",
    startedAt,
    status,
    rawKey,
  });
}

/**
 * The old board owns the canonical of a three-row group and two descriptions, one shared with the
 * surviving board. The foreign raw key is not source-owned and must not be offered for cleanup.
 */
async function scenario() {
  await seedSources();
  const canonical = await row(OLD, { dedupeKey: KEY_GROUP, jdHash: UNIQUE });
  const first = await row(KEEP, { dedupeKey: KEY_GROUP, jdHash: h("e") });
  const second = await row(KEEP, { dedupeKey: KEY_GROUP, jdHash: h("f") });
  const sharedOld = await row(OLD, { dedupeKey: KEY_SHARED_OLD, jdHash: SHARED });
  const sharedKeep = await row(KEEP, { dedupeKey: KEY_SHARED_KEEP, jdHash: SHARED });
  const uniqueOld = await row(OLD, { dedupeKey: KEY_UNIQUE_OLD, jdHash: UNIQUE });
  await rebuildDuplicates(db, NOW, { full: true });
  expect((await getJob(db, first))?.dupOf).toBe(canonical);
  expect((await getJob(db, second))?.dupOf).toBe(canonical);

  const ownPack = rawKey(OLD, "run-own");
  await addRun("run-own", OLD, NOW - 300, ownPack);
  await addRun("run-foreign", OLD, NOW - 200, "raw/somewhere/else.ndjson.gz");
  await addRun("run-bare", OLD, NOW - 100, null);
  for (const hash of [SHARED, UNIQUE, h("e"), h("f")])
    await blobs.put(jdKey(hash), new TextEncoder().encode(hash));
  await blobs.put(ownPack, new Uint8Array([1]));

  return { canonical, first, second, sharedOld, sharedKeep, uniqueOld, ownPack };
}

const visible = async () =>
  (await inspectJobs(db, { limit: 100 }, NOW)).jobs.map((j) => j.id).sort((a, b) => a - b);

describe("source retirement", () => {
  it("previews exactly what the write does, and a dry run changes nothing", async () => {
    const ids = await scenario();
    const jobsBefore = await db.select().from(schema.jobs);
    const sourcesBefore = await db.select().from(schema.sources);
    const runsBefore = await db.select().from(schema.runs);

    const dry = await retireSources(db, [OLD], { dryRun: true, now: NOW });
    expect(dry).toEqual({
      sources: [OLD],
      jobs: 3,
      rawKeys: [ids.ownPack],
      orphanJdHashes: [UNIQUE],
      dryRun: true,
    });
    expect(await db.select().from(schema.jobs)).toEqual(jobsBefore);
    expect(await db.select().from(schema.sources)).toEqual(sourcesBefore);
    expect(await db.select().from(schema.runs)).toEqual(runsBefore);

    const real = await retireSources(db, [OLD], { dryRun: false, now: NOW });
    expect(real).toEqual({ ...dry, dryRun: false });
    expect(await getJob(db, ids.canonical)).toBeUndefined();
  });

  it("removes only the retired board's jobs and sources, preserving history and every blob", async () => {
    const ids = await scenario();
    const blobsBefore = blobs.keys().sort();
    const runsBefore = await db.select().from(schema.runs);

    const result = await retireSources(db, [OLD], { now: NOW });

    expect(result).toMatchObject({ sources: [OLD], jobs: 3, dryRun: false });
    expect((await db.select().from(schema.sources)).map((s) => s.id)).toEqual([KEEP]);
    for (const id of [ids.canonical, ids.sharedOld, ids.uniqueOld])
      expect(await getJob(db, id)).toBeUndefined();
    for (const id of [ids.first, ids.second, ids.sharedKeep])
      expect(await getJob(db, id)).toBeDefined();

    expect(await db.select().from(schema.runs)).toEqual(runsBefore);
    expect(blobs.keys().sort()).toEqual(blobsBefore);
    expect(await blobs.has(jdKey(SHARED))).toBe(true);
    // A description another board also references is never an orphan candidate.
    expect(result.orphanJdHashes).toEqual([UNIQUE]);
    expect(result.rawKeys).toEqual([ids.ownPack]);
  });

  it("hands a duplicate group to the next surviving canonical and stays visible", async () => {
    const ids = await scenario();

    await retireSources(db, [OLD], { now: NOW });

    expect((await getJob(db, ids.first))?.dupOf).toBeNull();
    expect((await getJob(db, ids.first))?.updatedAt).toBe(NOW);
    expect((await getJob(db, ids.second))?.dupOf).toBe(ids.first);
    expect((await getJob(db, ids.second))?.updatedAt).toBe(NOW);
    expect(await visible()).toEqual([ids.first, ids.sharedKeep].sort((a, b) => a - b));
  });

  it("is idempotent for unknown and already-retired ids", async () => {
    await scenario();
    const empty = { sources: [], jobs: 0, rawKeys: [], orphanJdHashes: [], dryRun: false };

    expect(await retireSources(db, [], { now: NOW })).toEqual(empty);
    expect(await retireSources(db, ["greenhouse:missing"], { now: NOW })).toEqual(empty);
    await retireSources(db, [OLD], { now: NOW });
    expect(await retireSources(db, [OLD, "greenhouse:missing"], { now: NOW })).toEqual(empty);
  });

  it("refuses a source with a running run before writing anything", async () => {
    await scenario();
    await addRun("run-live", OLD, NOW - 10, null, "running");
    const jobsBefore = await db.select().from(schema.jobs);
    const sourcesBefore = await db.select().from(schema.sources);

    await expect(retireSources(db, [OLD], { dryRun: true, now: NOW })).rejects.toMatchObject({
      status: 409,
    });
    await expect(retireSources(db, [OLD], { dryRun: false, now: NOW })).rejects.toMatchObject({
      status: 409,
    });
    expect(await db.select().from(schema.jobs)).toEqual(jobsBefore);
    expect(await db.select().from(schema.sources)).toEqual(sourcesBefore);
  });

  it("bounds the request by source count", async () => {
    const tooMany = Array.from({ length: 11 }, (_, i) => `greenhouse:s${i}`);
    await expect(retireSources(db, tooMany)).rejects.toMatchObject({ status: 409 });
  });

  it("pages a source over the job cap across calls and cleans up only on the final page", async () => {
    await seedSources();
    await row(KEEP, { jdHash: SHARED });
    const rows = Array.from({ length: RETIRE_MAX_ROWS + 1 }, (_, i) => ({
      sourceId: OLD,
      postingId: `bulk-${String(i).padStart(5, "0")}`,
      company: "Old Co",
      companySlug: "old-co",
      title: `Job ${i}`,
      excerpt: "x",
      jdHash: i === 0 ? SHARED : KEPT,
      jdBytes: 1,
      sourceHash: h("d"),
      facts: {},
      sortAt: i,
      firstSeenAt: NOW,
      updatedAt: NOW,
    }));
    // D1 allows 100 bound parameters per statement; each job binds 13.
    for (let i = 0; i < rows.length; i += 5)
      await db.insert(schema.jobs).values(rows.slice(i, i + 5));
    const ownPack = rawKey(OLD, "run-own");
    await addRun("run-own", OLD, NOW - 300, ownPack);
    await blobs.put(ownPack, new Uint8Array([1]));

    const dry = await retireSources(db, [OLD], { dryRun: true, now: NOW });
    expect(dry).toMatchObject({
      sources: [OLD],
      jobs: RETIRE_MAX_ROWS + 1,
      rawKeys: [ownPack],
      orphanJdHashes: [KEPT],
      dryRun: true,
      done: false,
      remaining: RETIRE_MAX_ROWS + 1,
    });
    expect(await db.select().from(schema.jobs)).toHaveLength(RETIRE_MAX_ROWS + 2);
    expect(await db.select().from(schema.sources)).toHaveLength(2);
    expect(await blobs.has(ownPack)).toBe(true);

    let result = await retireSources(db, [OLD], { now: NOW, blobs });
    expect(result).toMatchObject({
      sources: [OLD],
      jobs: 1000,
      done: false,
      remaining: RETIRE_MAX_ROWS + 1 - 1000,
    });
    expect(result.rawKeys).toEqual([]);
    const [marked] = await db.select().from(schema.sources).where(eq(schema.sources.id, OLD));
    expect(marked?.status).toBe("retiring");
    // The retiring source cannot be handed to the cloud scheduler while pages remain.
    const claimed = (await claimDue(db, NOW + 365 * 86400, 10)).map((s) => s.id);
    expect(claimed).not.toContain(OLD);
    // Runs and raw packs stay until the final page.
    expect(await db.select().from(schema.runs).where(eq(schema.runs.sourceId, OLD))).toHaveLength(
      1,
    );
    expect(await blobs.has(ownPack)).toBe(true);

    let pages = 1;
    let deleted = result.jobs ?? 0;
    while (result.done === false) {
      result = await retireSources(db, [OLD], { now: NOW, blobs });
      pages++;
      expect(result.jobs ?? 0).toBeLessThanOrEqual(1000);
      deleted += result.jobs ?? 0;
    }
    expect(pages).toBe(6);
    expect(deleted).toBe(RETIRE_MAX_ROWS + 1);
    expect(result).toMatchObject({ done: true, remaining: 0, rawKeys: [ownPack] });
    expect((await db.select().from(schema.sources)).map((s) => s.id)).toEqual([KEEP]);
    expect(await db.select().from(schema.runs).where(eq(schema.runs.sourceId, OLD))).toHaveLength(
      0,
    );
    expect(await blobs.has(ownPack)).toBe(false);
    const queued = (await db.select().from(schema.blobGc)).map((r) => r.hash);
    expect(queued).toContain(KEPT);
    expect(queued).not.toContain(SHARED);
    // Re-calling after retirement is an idempotent empty result.
    expect(await retireSources(db, [OLD], { now: NOW, blobs })).toEqual({
      sources: [],
      jobs: 0,
      rawKeys: [],
      orphanJdHashes: [],
      dryRun: false,
    });
  });

  it("leaves raw packs as raw orphans if R2 deletion fails after the final D1 batch commits", async () => {
    await seedSources();
    await db.update(schema.sources).set({ status: "retiring" }).where(eq(schema.sources.id, OLD));
    await row(OLD, { jdHash: KEPT });
    const pack = rawKey(OLD, "run-raw-fail");
    await addRun("run-raw-fail", OLD, NOW - 10, pack);
    await blobs.put(pack, new Uint8Array([1]));
    const loud = vi.spyOn(console, "error").mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof retireSources>>;
    let logged = false;
    try {
      result = await retireSources(db, [OLD], {
        now: NOW,
        blobs: {
          ...blobs,
          deleteMany: async () => {
            throw new Error("R2 down");
          },
        },
      });
      logged = loud.mock.calls.length > 0;
    } finally {
      loud.mockRestore();
    }
    expect(result).toMatchObject({ done: true, remaining: 0, rawKeys: [pack] });
    expect(await db.select().from(schema.sources).where(eq(schema.sources.id, OLD))).toHaveLength(
      0,
    );
    expect(await db.select().from(schema.runs).where(eq(schema.runs.sourceId, OLD))).toHaveLength(
      0,
    );
    // The committed retirement stands; the unreferenced pack is now sweepRawOrphans' job.
    expect(await blobs.has(pack)).toBe(true);
    expect(logged).toBe(true);
  });

  it("pages away a source whose history exceeds the run cap", async () => {
    await seedSources();
    await row(OLD, { jdHash: KEPT });
    const ownPack = rawKey(OLD, "run-bound-00000");
    const history = Array.from({ length: RETIRE_MAX_ROWS + 1 }, (_, i) => ({
      id: `run-bound-${String(i).padStart(5, "0")}`,
      sourceId: OLD,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: NOW - i,
      status: "complete" as const,
      rawKey: i === 0 ? ownPack : null,
    }));
    // D1 allows 100 bound parameters per statement; each run binds 7.
    for (let i = 0; i < history.length; i += 10)
      await db.insert(schema.runs).values(history.slice(i, i + 10));
    await blobs.put(ownPack, new Uint8Array([1]));

    const dry = await retireSources(db, [OLD], { dryRun: true, now: NOW });
    expect(dry).toMatchObject({ jobs: 1, rawKeys: [ownPack], done: false, remaining: 1 });
    const result = await retireSources(db, [OLD], { now: NOW, blobs });
    expect(result).toMatchObject({
      sources: [OLD],
      jobs: 1,
      rawKeys: [ownPack],
      orphanJdHashes: [KEPT],
      done: true,
      remaining: 0,
    });
    expect(await db.select().from(schema.sources)).toHaveLength(1);
    expect(await db.select().from(schema.runs).where(eq(schema.runs.sourceId, OLD))).toHaveLength(
      0,
    );
    expect(await blobs.has(ownPack)).toBe(false);
  });
});
