import { jdKey, memoryBlobs, rawKey, saveHousekeepingRun, schema } from "@tallo/db";
import { testDb } from "@tallo/db/testing";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { INGEST, WRONG } from "./support.ts";

const HOUR = 3600;
const DAY = 86400;
const hash = (c: string) => c.repeat(64);

function setup() {
  const db = testDb();
  const now = Math.floor(Date.now() / 1000);
  let clock = now;
  const blobs = memoryBlobs(() => clock);
  const app = createApp({ db, blobs, ingestToken: INGEST });
  const call = (path: string, token: string | null, json?: unknown) =>
    app.request(path, {
      method: path.endsWith("/status") && json === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
  return {
    db,
    blobs,
    call,
    now,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

async function job(
  db: ReturnType<typeof testDb>,
  postingId: string,
  over: Partial<typeof schema.jobs.$inferInsert> = {},
) {
  const now = Math.floor(Date.now() / 1000);
  await db.insert(schema.jobs).values({
    sourceId: "greenhouse:acme",
    postingId,
    company: "Acme",
    companySlug: "acme",
    title: `Engineer ${postingId}`,
    excerpt: "",
    jdHash: hash("a"),
    jdBytes: 10,
    sourceHash: hash("b"),
    facts: {},
    sortAt: now,
    firstSeenAt: now,
    updatedAt: now,
    ...over,
  });
}

const pageBodies = {
  purge: { dryRun: true, limit: 1 },
  "blob-gc": { dryRun: true, limit: 10 },
  "jd-orphans": { dryRun: true, limit: 100 },
  "raw-orphans": { dryRun: true, limit: 100 },
  scratch: { dryRun: true, limit: 100 },
};

describe("admin maintenance routes", () => {
  it("needs the ingest token on every route", async () => {
    const { call } = setup();
    expect((await call("/v1/admin/maintenance/status", null)).status).toBe(401);
    for (const [route, body] of Object.entries(pageBodies)) {
      expect((await call(`/v1/admin/maintenance/${route}`, null, body)).status).toBe(401);
      expect((await call(`/v1/admin/maintenance/${route}`, WRONG, body)).status).toBe(401);
    }
  });

  it("purge dryRun previews without deleting, real run deletes and queues hashes", async () => {
    const { db, call, now } = setup();
    await job(db, "old-1", { closedAt: now - 60 * DAY, jdHash: hash("1"), jdBytes: 11 });
    await job(db, "old-2", { closedAt: now - 60 * DAY, jdHash: hash("2"), jdBytes: 22 });
    await job(db, "open", { closedAt: null, jdHash: hash("3") });

    const dry = (await (
      await call("/v1/admin/maintenance/purge", INGEST, { dryRun: true, limit: 5 })
    ).json()) as Record<string, unknown>;
    expect(
      (await call("/v1/admin/maintenance/purge", INGEST, { dryRun: true, limit: 5001 })).status,
    ).toBe(400);
    expect(dry).toMatchObject({
      dryRun: true,
      counts: { jobs: 2 },
      bytes: 33,
      nextCursor: null,
    });
    expect(dry.sampleKeys).toHaveLength(2);
    expect(await db.select().from(schema.jobs)).toHaveLength(3);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);

    const real = (await (
      await call("/v1/admin/maintenance/purge", INGEST, { dryRun: false, limit: 5 })
    ).json()) as { counts: { jobs: number } };
    expect(real.counts.jobs).toBe(2);
    expect((await db.select().from(schema.jobs)).map((row) => row.postingId)).toEqual(["open"]);
    expect((await db.select().from(schema.blobGc)).map((row) => row.hash).sort()).toEqual([
      hash("1"),
      hash("2"),
    ]);
  });

  it("blob-gc dryRun deletes nothing, real run deletes only unreferenced old hashes", async () => {
    const { db, blobs, call, now } = setup();
    const used = hash("4");
    const orphan = hash("5");
    await job(db, "keep", { jdHash: used });
    await blobs.put(jdKey(used), new Uint8Array(3));
    await blobs.put(jdKey(orphan), new Uint8Array(7));
    await db.insert(schema.blobGc).values([
      { hash: used, queuedAt: now - 2 * HOUR },
      { hash: orphan, queuedAt: now - 2 * HOUR },
    ]);

    const dry = (await (
      await call("/v1/admin/maintenance/blob-gc", INGEST, { dryRun: true, limit: 10 })
    ).json()) as { counts: Record<string, number> };
    expect(dry.counts).toMatchObject({ selected: 2, deleted: 0, referenced: 1 });
    expect(await blobs.has(jdKey(orphan))).toBe(true);
    expect(await db.select().from(schema.blobGc)).toHaveLength(2);

    const real = (await (
      await call("/v1/admin/maintenance/blob-gc", INGEST, { dryRun: false, limit: 10 })
    ).json()) as { counts: Record<string, number>; bytes: number };
    expect(real.counts).toMatchObject({ deleted: 1, referenced: 1, restored: 0 });
    expect(real.bytes).toBe(7);
    expect(await blobs.has(jdKey(used))).toBe(true);
    expect(await blobs.has(jdKey(orphan))).toBe(false);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);
  });

  it("jd-orphans dryRun queues nothing; real run queues the unreferenced hash", async () => {
    const { db, blobs, call } = setup();
    const referenced = hash("6");
    const orphan = hash("7");
    await job(db, "keep", { jdHash: referenced });
    await blobs.put(jdKey(referenced), new Uint8Array(10));
    await blobs.put(jdKey(orphan), new Uint8Array(4));

    const dry = (await (
      await call("/v1/admin/maintenance/jd-orphans", INGEST, { dryRun: true, limit: 100 })
    ).json()) as { counts: Record<string, number>; bytes: number; sampleKeys: string[] };
    expect(dry.counts).toMatchObject({ seen: 2, orphans: 1, queued: 0 });
    expect(dry.bytes).toBe(4);
    expect(dry.sampleKeys).toEqual([jdKey(orphan)]);
    expect(await db.select().from(schema.blobGc)).toHaveLength(0);

    const real = (await (
      await call("/v1/admin/maintenance/jd-orphans", INGEST, { dryRun: false, limit: 100 })
    ).json()) as { counts: Record<string, number> };
    expect(real.counts).toMatchObject({ orphans: 1, queued: 1 });
    expect((await db.select().from(schema.blobGc)).map((row) => row.hash)).toEqual([orphan]);
    expect(await blobs.has(jdKey(orphan))).toBe(true);
  });

  it("raw-orphans dryRun deletes nothing; real run deletes only old unreferenced packs", async () => {
    const { db, blobs, call, now, setClock } = setup();
    const oldOrphan = rawKey("greenhouse:acme", "run-orphan");
    const oldReferenced = rawKey("greenhouse:acme", "run-ref");
    setClock(now - 8 * DAY);
    await blobs.put(oldOrphan, new Uint8Array(5));
    await blobs.put(oldReferenced, new Uint8Array(5));
    setClock(now);
    await db.insert(schema.runs).values({
      id: "run-ref",
      sourceId: "greenhouse:acme",
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now - 8 * DAY,
      status: "complete",
      rawKey: oldReferenced,
    });

    const dry = (await (
      await call("/v1/admin/maintenance/raw-orphans", INGEST, { dryRun: true, limit: 100 })
    ).json()) as { counts: Record<string, number> };
    expect(dry.counts).toMatchObject({ old: 2, referenced: 1, orphans: 1, deleted: 0 });
    expect(await blobs.has(oldOrphan)).toBe(true);

    const real = (await (
      await call("/v1/admin/maintenance/raw-orphans", INGEST, { dryRun: false, limit: 100 })
    ).json()) as { counts: Record<string, number> };
    expect(real.counts).toMatchObject({ orphans: 1, deleted: 1 });
    expect(await blobs.has(oldOrphan)).toBe(false);
    expect(await blobs.has(oldReferenced)).toBe(true);
  });

  it("scratch dryRun reports without deleting; real run deletes eligible work objects", async () => {
    const { db, blobs, call, now, setClock } = setup();
    await db.insert(schema.runs).values([
      {
        id: "run-done",
        sourceId: "greenhouse:acme",
        runnerId: "mac",
        collectorVersion: "t",
        startedAt: now - 3 * DAY,
        status: "complete",
      },
      {
        id: "run-live",
        sourceId: "greenhouse:acme",
        runnerId: "mac",
        collectorVersion: "t",
        startedAt: now - 100,
        status: "running",
      },
    ]);
    setClock(now - 2 * DAY);
    await blobs.put("work/run-done/plan.json", new Uint8Array(3));
    await blobs.put("work/run-live/plan.json", new Uint8Array(4));
    setClock(now);

    const dry = (await (
      await call("/v1/admin/maintenance/scratch", INGEST, { dryRun: true, limit: 100 })
    ).json()) as { counts: Record<string, number>; bytes: number; nextCursor: string | null };
    expect(dry.counts).toMatchObject({ seen: 2, eligible: 1, deleted: 0 });
    expect(dry.bytes).toBe(3);
    expect(dry.nextCursor).toBeNull();
    expect(await blobs.has("work/run-done/plan.json")).toBe(true);

    const real = (await (
      await call("/v1/admin/maintenance/scratch", INGEST, { dryRun: false, limit: 100 })
    ).json()) as { counts: Record<string, number> };
    expect(real.counts).toMatchObject({ eligible: 1, deleted: 1 });
    expect(await blobs.has("work/run-done/plan.json")).toBe(false);
    expect(await blobs.has("work/run-live/plan.json")).toBe(true);
    expect(await db.select().from(schema.scratchState)).toHaveLength(0);
  });

  it("status shows backlogs, scratch, regroup age and the persisted housekeeping summary", async () => {
    const { db, call, now } = setup();
    await job(db, "old", { closedAt: now - 60 * DAY });
    await db.insert(schema.blobGc).values({ hash: hash("8"), queuedAt: now - 2 * HOUR });
    await db.insert(schema.regroupState).values({ id: 1, checkedAt: now - 7 * DAY });
    await db.insert(schema.regroupProgress).values({ id: 1, cursor: "i1:cursor" });
    await db.insert(schema.scratchState).values({ id: 1, cursor: "work-run/" });
    await saveHousekeepingRun(db, {
      startedAt: now - 30,
      finishedAt: now - 20,
      ms: 10_000,
      steps: [
        {
          step: "scratchGc",
          ok: true,
          error: null,
          counts: { seen: 12, deleted: 3 },
          startedAt: now - 21,
          ms: 5,
        },
      ],
    });

    const status = (await (await call("/v1/admin/maintenance/status", INGEST)).json()) as {
      blobGc: { backlog: number; ready: number };
      closedOver30d: number;
      scratch: { cursor: string | null; seen: number; deleted: number };
      regroup: { ageSeconds: number; cursor: string | null };
      housekeeping: { steps: { step: string }[] };
    };
    expect(status.blobGc).toMatchObject({ backlog: 1, ready: 1 });
    expect(status.closedOver30d).toBe(1);
    expect(status.scratch).toMatchObject({ cursor: "work-run/", seen: 12, deleted: 3 });
    expect(status.regroup.ageSeconds).toBeGreaterThanOrEqual(7 * DAY);
    expect(status.regroup.cursor).toBe("i1:cursor");
    expect(status.housekeeping.steps[0]?.step).toBe("scratchGc");
  });
});
