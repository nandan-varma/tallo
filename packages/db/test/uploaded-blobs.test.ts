import { prepareJob } from "@tallo/catalog";
import type { MappedJob, SourceConfig } from "@tallo/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyJobs,
  drainBlobGc,
  finalize,
  jdKey,
  memoryBlobs,
  schema,
  startRun,
} from "../src/index.ts";
import { testDb } from "../src/testing.ts";

const T = 2_000_000_000;
let db: ReturnType<typeof testDb>;
let blobs: ReturnType<typeof memoryBlobs>;
let n = 0;

const source = (key: string): SourceConfig => ({
  id: `greenhouse:${key}`,
  platform: "greenhouse",
  key,
  company: `Company ${key}`,
  params: {},
});
const mapped = (postingId: string, over: Partial<MappedJob> = {}): MappedJob => ({
  postingId,
  title: `Engineer ${postingId}`,
  description: `Description ${postingId}`,
  locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
  compensation: [],
  experience: [],
  extras: {},
  ...over,
});
const prepare = (s: SourceConfig, postingId: string, over: Partial<MappedJob> = {}) =>
  prepareJob(mapped(postingId, over), s, "a".repeat(64));
const start = async (s: SourceConfig) => {
  const runId = `run-up-${String(++n).padStart(4, "0")}`;
  await startRun(db, { runId, source: s, runnerId: "mac", collectorVersion: "t", startedAt: T }, T);
  return runId;
};
const counting = () => {
  const checked: string[] = [];
  return {
    checked,
    store: {
      ...blobs,
      has: async (key: string) => {
        checked.push(key);
        return blobs.has(key);
      },
    },
  };
};

beforeEach(() => {
  db = testDb();
  blobs = memoryBlobs();
  n = 0;
});

describe("uploaded descriptions skip R2 HEADs", () => {
  it("reports a new description missing without a HEAD, then writes it after upload with one post-check", async () => {
    const runId = await start(source("new"));
    const p = await prepare(source("new"), "1");
    const { checked, store } = counting();

    expect(await applyJobs(db, store, runId, [p.facts], T, { uploaded: [] })).toEqual({
      applied: 0,
      invalid: [],
      bounded: [],
      missingBlobs: [p.facts.jdHash],
    });
    expect(checked).toEqual([]);

    await blobs.put(jdKey(p.facts.jdHash), p.jd);
    expect(await applyJobs(db, store, runId, [p.facts], T, { uploaded: [p.facts.jdHash] })).toEqual(
      { applied: 1, invalid: [], bounded: [], missingBlobs: [] },
    );
    // The uploaded hash is re-checked once after the batch (the GC race backstop).
    expect(checked).toEqual([jdKey(p.facts.jdHash)]);
  });

  it("re-checks an uploaded description so a concurrent GC delete cannot leave a dangling row", async () => {
    const runId = await start(source("uploaded-race"));
    const p = await prepare(source("uploaded-race"), "1");
    // An eligible queue row left behind from an older missing description: a drain that selected it
    // before the upload can delete the freshly uploaded object and drop its queue row.
    await db.insert(schema.blobGc).values({ hash: p.facts.jdHash, queuedAt: T - 7200 });
    const first = counting();
    expect(await applyJobs(db, first.store, runId, [p.facts], T, { uploaded: [] })).toMatchObject({
      applied: 0,
      missingBlobs: [p.facts.jdHash],
    });
    expect(first.checked).toEqual([jdKey(p.facts.jdHash)]); // queued: one HEAD, sees it missing

    await blobs.put(jdKey(p.facts.jdHash), p.jd);
    expect(await drainBlobGc(db, blobs, T)).toMatchObject({ deleted: 1 });
    expect(await blobs.has(jdKey(p.facts.jdHash))).toBe(false);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);

    const second = counting();
    const result = await applyJobs(db, second.store, runId, [p.facts], T, {
      uploaded: [p.facts.jdHash],
    });
    expect(result).toMatchObject({ applied: 1, missingBlobs: [p.facts.jdHash] });
    expect(second.checked).toEqual([jdKey(p.facts.jdHash)]);
    const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.postingId, "1"));
    expect(row?.sourceHash).toBe("");
  });

  it("trusts a description another open row already references, without a HEAD", async () => {
    const a = source("ref-a");
    const b = source("ref-b");
    const runA = await start(a);
    const pA = await prepare(a, "a1", { description: "Shared description" });
    await blobs.put(jdKey(pA.facts.jdHash), pA.jd);
    expect(
      await applyJobs(db, blobs, runA, [pA.facts], T, { uploaded: [pA.facts.jdHash] }),
    ).toMatchObject({ applied: 1 });

    const runB = await start(b);
    const pB = await prepare(b, "b1", { description: "Shared description" });
    expect(pB.facts.jdHash).toBe(pA.facts.jdHash);
    const { checked, store } = counting();
    expect(await applyJobs(db, store, runB, [pB.facts], T, { uploaded: [] })).toEqual({
      applied: 1,
      invalid: [],
      bounded: [],
      missingBlobs: [],
    });
    expect(checked).toEqual([]);
  });

  it("treats source_hash empty as unknown: never trusts it and forces a re-upload", async () => {
    const a = source("unknown-a");
    const b = source("unknown-b");
    const p = await prepare(a, "1", { description: "Lost description" });
    const runA = await start(a);
    await blobs.put(jdKey(p.facts.jdHash), p.jd);
    expect(
      await applyJobs(db, blobs, runA, [p.facts], T, { uploaded: [p.facts.jdHash] }),
    ).toMatchObject({ applied: 1 });
    await db
      .update(schema.jobs)
      .set({ sourceHash: "" })
      .where(eq(schema.jobs.jdHash, p.facts.jdHash));

    const runB = await start(b);
    const pB = await prepare(b, "2", { description: "Lost description" });
    const { checked, store } = counting();
    expect(await applyJobs(db, store, runB, [pB.facts], T, { uploaded: [] })).toMatchObject({
      applied: 0,
      missingBlobs: [p.facts.jdHash],
    });
    expect(checked).toEqual([]);
    await blobs.put(jdKey(p.facts.jdHash), p.jd);
    expect(
      await applyJobs(db, store, runB, [pB.facts], T, { uploaded: [p.facts.jdHash] }),
    ).toMatchObject({ applied: 1, missingBlobs: [] });
    // Still one post-batch HEAD: no row references the hash with a non-empty source_hash.
    expect(checked).toEqual([jdKey(p.facts.jdHash)]);
  });

  it("still checks a hash queued in blob_gc, even when a row references it or it was uploaded", async () => {
    const a = source("gc-a");
    const b = source("gc-b");
    const p = await prepare(a, "1", { description: "Queued description" });
    const runA = await start(a);
    await blobs.put(jdKey(p.facts.jdHash), p.jd);
    expect(
      await applyJobs(db, blobs, runA, [p.facts], T, { uploaded: [p.facts.jdHash] }),
    ).toMatchObject({ applied: 1 });
    await db.insert(schema.blobGc).values({ hash: p.facts.jdHash, queuedAt: T - 7200 });

    // Referenced by an open row, not uploaded: the queue row forces a HEAD (and a post-check for the new row).
    const runB = await start(b);
    const pB = await prepare(b, "2", { description: "Queued description" });
    const first = counting();
    expect(await applyJobs(db, first.store, runB, [pB.facts], T, { uploaded: [] })).toMatchObject({
      applied: 1,
      missingBlobs: [],
    });
    expect(first.checked).toEqual([jdKey(p.facts.jdHash), jdKey(p.facts.jdHash)]);

    // Uploaded this call but queued: checked before writing and again after.
    const c = source("gc-c");
    const runC = await start(c);
    const pC = await prepare(c, "3", { description: "Queued description" });
    const second = counting();
    expect(
      await applyJobs(db, second.store, runC, [pC.facts], T, { uploaded: [p.facts.jdHash] }),
    ).toMatchObject({ applied: 1, missingBlobs: [] });
    expect(second.checked).toEqual([jdKey(p.facts.jdHash), jdKey(p.facts.jdHash)]);

    // Same posting changed with the same description while queued: HEAD once, no post-check for a prior row
    // whose description did not change (GC repair owns that race).
    await finalize(db, runA, {
      seenIds: ["1"],
      listingComplete: true,
      detailsComplete: true,
      emptyIsAuthoritative: false,
      requests: 1,
      finishedAt: T,
      rawKey: null,
      issues: [],
      boardNotFound: false,
      notModified: false,
      validator: null,
    });
    const runA2 = await start(a);
    const changed = await prepare(a, "1", {
      title: "Senior Engineer 1",
      description: "Queued description",
    });
    const third = counting();
    expect(
      await applyJobs(db, third.store, runA2, [changed.facts], T, { uploaded: [] }),
    ).toMatchObject({ applied: 1, missingBlobs: [] });
    expect(third.checked).toEqual([jdKey(p.facts.jdHash)]);

    // Queued and missing: one HEAD reports it missing.
    await blobs.delete(jdKey(p.facts.jdHash));
    const d = source("gc-d");
    const runD = await start(d);
    const pD = await prepare(d, "4", { description: "Queued description" });
    const fourth = counting();
    expect(
      await applyJobs(db, fourth.store, runD, [pD.facts], T, { uploaded: [p.facts.jdHash] }),
    ).toMatchObject({ applied: 0, missingBlobs: [p.facts.jdHash] });
    expect(fourth.checked).toEqual([jdKey(p.facts.jdHash)]);
  });

  it("keeps the old HEAD check for callers that do not declare uploaded hashes", async () => {
    const runId = await start(source("legacy"));
    const p = await prepare(source("legacy"), "1");
    await blobs.put(jdKey(p.facts.jdHash), p.jd);
    const { checked, store } = counting();
    expect(await applyJobs(db, store, runId, [p.facts], T)).toMatchObject({
      applied: 1,
      missingBlobs: [],
    });
    expect(checked).toContain(jdKey(p.facts.jdHash));
  });
});
