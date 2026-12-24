import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { prepareJob } from "@tallo/catalog";
import {
  applyJobs,
  drainBlobGc,
  enqueueBlobGc,
  finalize,
  jdKey,
  measure,
  memoryBlobs,
  meterD1,
  pruneRuns,
  retireSources,
  schema,
  startRun,
  sweepJdOrphans,
  sweepRawPacks,
  sweepScratch,
} from "@tallo/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { createApp } from "../src/app.ts";
import { r2 } from "../src/r2.ts";

// The other API tests run on a SQLite proxy. This one uses wrangler's local D1 (workerd, the same binding code path
// and drizzle's d1 driver as production), which is where a statement D1 refuses (#251's raw SQL batch item) shows.
const TOKEN = "ingest-token";
const MIGRATIONS = new URL("../../../packages/db/drizzle/", import.meta.url);
const source = {
  id: "greenhouse:acme",
  platform: "greenhouse",
  key: "acme",
  company: "Acme",
  params: {},
};

const persist = mkdtempSync(`${tmpdir()}/tallo-d1-`);
let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database; BLOBS: R2Bucket }>>>;

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database; BLOBS: R2Bucket }>({
    configPath: fileURLToPath(new URL("../wrangler.json", import.meta.url)),
    persist: { path: persist },
  });
  const { DB } = proxy.env;
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const statements = readFileSync(new URL(file, MIGRATIONS), "utf8")
      .split("--> statement-breakpoint")
      .filter((s) => s.trim());
    if (statements.length) await DB.batch(statements.map((s) => DB.prepare(s)));
  }
}, 60_000);

beforeEach(async () => {
  const { DB, BLOBS } = proxy.env;
  await DB.batch(
    [
      "jobs",
      "blob_gc",
      "runs",
      "sources",
      "scratch_state",
      "housekeeping_runs",
      "regroup_state",
      "regroup_progress",
    ].map((table) => DB.prepare(`DELETE FROM ${table}`)),
  );
  let cursor: string | undefined;
  for (;;) {
    const listed = await BLOBS.list(cursor ? { cursor } : {});
    if (listed.objects.length > 0) await BLOBS.delete(listed.objects.map((o) => o.key));
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
});

afterAll(async () => {
  await proxy?.dispose();
  rmSync(persist, { recursive: true, force: true });
});

const HOUR = 3600;
const DAY = 86400;
const hash = (c: string) => c.repeat(64);
const metered = () => ({
  db: drizzle(meterD1(proxy.env.DB), { schema }),
  blobs: r2(proxy.env.BLOBS),
});

interface SeedJob {
  postingId: string;
  jdHash: string;
  sourceId?: string;
  closedAt?: number | null;
  jdBytes?: number;
  sourceHash?: string;
  dedupeKey?: string | null;
  dupOf?: number | null;
}

/** Bulk-seed jobs via real D1 (unmetered test setup; one JSON parameter per chunk). */
async function seedJobs(rows: SeedJob[]) {
  const now = Math.floor(Date.now() / 1000);
  const { DB } = proxy.env;
  for (let i = 0; i < rows.length; i += 200) {
    const part = rows.slice(i, i + 200).map((row) => ({
      sourceId: "greenhouse:acme",
      company: "Acme",
      companySlug: "acme",
      title: `Engineer ${row.postingId}`,
      excerpt: "",
      jdBytes: 1,
      sourceHash: hash("b"),
      facts: "{}",
      sortAt: now,
      firstSeenAt: now,
      updatedAt: now,
      closedAt: null,
      dedupeKey: null,
      dupOf: null,
      ...row,
    }));
    await DB.prepare(
      `INSERT INTO jobs (source_id, posting_id, company, company_slug, title, excerpt, jd_hash, jd_bytes, source_hash, facts, sort_at, first_seen_at, updated_at, closed_at, dedupe_key, dup_of)
       SELECT json_extract(value, '$.sourceId'), json_extract(value, '$.postingId'), json_extract(value, '$.company'), json_extract(value, '$.companySlug'), json_extract(value, '$.title'), json_extract(value, '$.excerpt'), json_extract(value, '$.jdHash'), json_extract(value, '$.jdBytes'), json_extract(value, '$.sourceHash'), json_extract(value, '$.facts'), json_extract(value, '$.sortAt'), json_extract(value, '$.firstSeenAt'), json_extract(value, '$.updatedAt'), json_extract(value, '$.closedAt'), json_extract(value, '$.dedupeKey'), json_extract(value, '$.dupOf')
       FROM json_each(?)`,
    )
      .bind(JSON.stringify(part))
      .run();
  }
}

it("starts and finalizes a run on a real D1 binding", async () => {
  const db = drizzle(proxy.env.DB, { schema });
  const app = createApp({ db, blobs: memoryBlobs(), ingestToken: TOKEN });
  const call = (path: string, json: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(json),
    });
  const now = Math.floor(Date.now() / 1000);
  const runId = "run-d1-real";

  const started = await call("/v1/runs", {
    runId,
    source,
    runnerId: "mac",
    collectorVersion: "t",
    startedAt: now,
  });
  expect(started.status).toBe(201);
  // A second start of a live source is refused, not a 500.
  const busy = await call("/v1/runs", {
    runId: "run-d1-second",
    source,
    runnerId: "mac",
    collectorVersion: "t",
    startedAt: now,
  });
  expect(busy.status).toBe(409);

  const finalized = await call(`/v1/runs/${runId}/finalize`, {
    seenIds: [],
    listingComplete: true,
    detailsComplete: true,
    emptyIsAuthoritative: true,
    requests: 1,
    finishedAt: now + 1,
    issues: [],
  });
  expect(finalized.status).toBe(200);
  const [row] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  expect(row?.status).toBe("complete");
});

it("lets exactly one of two concurrent starts claim a source", async () => {
  const db = drizzle(proxy.env.DB, { schema });
  const app = createApp({ db, blobs: memoryBlobs(), ingestToken: TOKEN });
  const start = (runId: string) =>
    app.request("/v1/runs", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        runId,
        source: { ...source, id: "greenhouse:race", key: "race" },
        runnerId: "mac",
        collectorVersion: "t",
        startedAt: Math.floor(Date.now() / 1000),
      }),
    });
  const statuses = (await Promise.all([start("run-race-a"), start("run-race-b")])).map(
    (r) => r.status,
  );
  expect(statuses.sort()).toEqual([201, 409]);
  const rows = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.sourceId, "greenhouse:race"));
  expect(rows).toHaveLength(1);
});

it("purges over 1,000 stale jobs across D1 batches through the metered binding", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  const rows = Array.from({ length: 1005 }, (_, i) => ({
    postingId: `old-${i}`,
    jdHash: i.toString(16).padStart(64, "0"),
    closedAt: now - 60 * DAY,
    jdBytes: 2,
  }));
  await seedJobs(rows);
  await seedJobs([{ postingId: "open", jdHash: rows[0]!.jdHash }]);
  const app = createApp({ db, blobs, ingestToken: TOKEN });

  let body: { counts: { jobs: number }; bytes: number };
  const cost = await measure(async () => {
    const response = await app.request("/v1/admin/maintenance/purge", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false, limit: 5000 }),
    });
    expect(response.status).toBe(200);
    body = (await response.json()) as typeof body;
  });

  expect(body!).toMatchObject({ counts: { jobs: 1005 }, bytes: 2010 });
  expect(cost.statements).toBeGreaterThan(0);
  const remaining = await db.select().from(schema.jobs);
  expect(remaining.map((row) => row.postingId)).toEqual(["open"]);
  const queued = await db.select().from(schema.blobGc);
  expect(queued).toHaveLength(1004);
  // The open row still references the first hash, so purge did not queue it.
  expect(queued.some((row) => row.hash === rows[0]!.jdHash)).toBe(false);
});

it("enqueues blob GC hashes with ON CONFLICT on real D1", async () => {
  const { db } = metered();
  const a = hash("a");
  const b = hash("b");
  const now = Math.floor(Date.now() / 1000);
  await enqueueBlobGc(db, [a, b], now);
  await enqueueBlobGc(db, [a], now + 50);
  const queued = await db.select().from(schema.blobGc);
  expect(queued.sort((x, y) => x.hash.localeCompare(y.hash))).toEqual(
    [
      { hash: a, queuedAt: now + 50 },
      { hash: b, queuedAt: now },
    ].sort((x, y) => x.hash.localeCompare(y.hash)),
  );
});

it("drains blob GC on real D1, deleting orphans and repairing missing referenced blobs", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  const present = hash("1");
  const orphan = hash("2");
  const missing = hash("3");
  await seedJobs([
    { postingId: "present", jdHash: present, sourceHash: hash("a") },
    { postingId: "missing", jdHash: missing, sourceHash: hash("b") },
  ]);
  await blobs.put(jdKey(present), new Uint8Array([1, 2]));
  await blobs.put(jdKey(orphan), new Uint8Array([3, 4, 5]));
  await db.insert(schema.blobGc).values([
    { hash: present, queuedAt: now - 2 * HOUR },
    { hash: orphan, queuedAt: now - 2 * HOUR },
    { hash: missing, queuedAt: now - 2 * HOUR },
  ]);

  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  let result: Awaited<ReturnType<typeof drainBlobGc>>;
  try {
    result = await drainBlobGc(db, blobs, now);
  } finally {
    quiet.mockRestore();
  }
  expect(result).toMatchObject({
    selected: 3,
    referenced: 2,
    deleted: 1,
    repaired: 1,
    restored: 0,
    missing: 0,
    bytes: 3,
  });
  expect(await blobs.has(jdKey(orphan))).toBe(false);
  expect(await blobs.has(jdKey(present))).toBe(true);
  const jobs = await db.select().from(schema.jobs);
  expect(jobs.find((row) => row.postingId === "present")?.sourceHash).toBe(hash("a"));
  expect(jobs.find((row) => row.postingId === "missing")?.sourceHash).toBe("");
  expect(await db.select().from(schema.blobGc)).toEqual([{ hash: missing, queuedAt: now }]);
});

it("does not finalize a run reaped between its read and batch on real D1", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  const board = { ...source, id: "greenhouse:race-reap", key: "race-reap" };
  const job = await prepareJob(
    {
      postingId: "gone",
      title: "Software Engineer",
      description: "Description.",
      locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
      compensation: [],
      experience: [],
      extras: {},
    },
    board,
    hash("a"),
  );
  await blobs.put(jdKey(job.facts.jdHash), job.jd);
  await startRun(
    db,
    {
      runId: "run-race-reap-1",
      source: board,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now,
    },
    now,
  );
  await applyJobs(db, blobs, "run-race-reap-1", [job.facts], now, {
    uploaded: [job.facts.jdHash],
  });
  const first = await finalize(
    db,
    "run-race-reap-1",
    {
      seenIds: ["gone"],
      listingComplete: true,
      detailsComplete: true,
      emptyIsAuthoritative: false,
      requests: 1,
      finishedAt: now + 1,
      issues: [],
    },
    now + 1,
  );
  expect(first).toMatchObject({ status: "complete", applied: true });
  // Seed a second run and mark it absent once; then a complete listing without it would close it.
  await startRun(
    db,
    {
      runId: "run-race-reap-2",
      source: board,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now + 2,
    },
    now + 2,
  );
  await finalize(
    db,
    "run-race-reap-2",
    {
      seenIds: [],
      listingComplete: true,
      detailsComplete: true,
      emptyIsAuthoritative: true,
      requests: 1,
      finishedAt: now + 3,
      issues: [],
    },
    now + 3,
  );
  expect(await db.select().from(schema.jobs)).toHaveLength(1);

  await startRun(
    db,
    {
      runId: "run-race-reap-3",
      source: board,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now + 4,
    },
    now + 4,
  );
  // The hourly reaper marks the run partial after finalize's read, before its batch executes.
  const base = db;
  const racing = new Proxy(db, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: never) => {
          await base
            .update(schema.runs)
            .set({ status: "partial", finishedAt: now + 5 })
            .where(eq(schema.runs.id, "run-race-reap-3"));
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as typeof db;
  const result = await finalize(
    racing,
    "run-race-reap-3",
    {
      seenIds: [],
      listingComplete: true,
      detailsComplete: true,
      emptyIsAuthoritative: true,
      requests: 1,
      finishedAt: now + 6,
      issues: [],
    },
    now + 6,
  );
  expect(result).toMatchObject({ status: "partial", applied: false });
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, "run-race-reap-3"));
  expect(run).toMatchObject({ status: "partial", finishedAt: now + 5 });
  // The guarded closure update did not run: the first absence was not counted again and nothing closed.
  const jobs = await db.select().from(schema.jobs);
  expect(jobs[0]).toMatchObject({ absentRuns: 1, closedAt: null });
});

it("retires a large board in pages on real D1 and removes history on the final page", async () => {
  const { db } = metered();
  const now = Math.floor(Date.now() / 1000);
  const sourceId = "greenhouse:paged";
  await db.insert(schema.sources).values({
    id: sourceId,
    platform: "greenhouse",
    key: "paged",
    company: "Paged Co",
    companySlug: "paged-co",
    params: {},
    status: "retiring",
  });
  await db.insert(schema.runs).values({
    id: "run-history",
    sourceId,
    runnerId: "mac",
    collectorVersion: "t",
    startedAt: now - 100,
    status: "complete",
  });
  await seedJobs(
    Array.from({ length: 1005 }, (_, i) => ({
      sourceId,
      postingId: `paged-${i}`,
      jdHash: i.toString(16).padStart(64, "0"),
    })),
  );

  const first = await retireSources(db, [sourceId], { now });
  expect(first).toMatchObject({ done: false, remaining: 5, jobs: 1000 });
  expect((await db.select().from(schema.sources))[0]?.status).toBe("retiring");
  expect(await db.select().from(schema.runs)).toHaveLength(1);

  const second = await retireSources(db, [sourceId], { now });
  expect(second).toMatchObject({ done: true, remaining: 0, jobs: 5 });
  expect(await db.select().from(schema.sources)).toHaveLength(0);
  expect(await db.select().from(schema.runs)).toHaveLength(0);
  expect(await db.select().from(schema.jobs)).toHaveLength(0);
  expect(await db.select().from(schema.blobGc)).toHaveLength(1005);
});

it("sweeps jd orphans through real D1 and the R2 wrapper", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  const referencedJd = hash("6");
  const orphanJd = hash("7");
  await seedJobs([{ postingId: "keep", jdHash: referencedJd }]);
  await blobs.put(jdKey(referencedJd), new Uint8Array(10));
  await blobs.put(jdKey(orphanJd), new Uint8Array(4));

  const jd = await sweepJdOrphans(db, blobs, now, { limit: 100 });
  expect(jd.counts).toMatchObject({ seen: 2, referenced: 1, orphans: 1, queued: 1 });
  expect(await blobs.has(jdKey(orphanJd))).toBe(true);
  expect((await db.select().from(schema.blobGc)).map((row) => row.hash)).toEqual([orphanJd]);
});

it("sweeps every raw/ object in R2 list pages on the real R2 binding, leaving jd/ alone", async () => {
  const { blobs } = metered();
  await blobs.put("raw/greenhouse:acme/run-a.ndjson.gz", new Uint8Array(4));
  await blobs.put("raw/lever:other/run-b.ndjson.gz", new Uint8Array(6));
  await blobs.put(jdKey(hash("a")), new Uint8Array(8));

  const dry = await sweepRawPacks(blobs, { dryRun: true, limit: 1 });
  expect(dry).toMatchObject({
    dryRun: true,
    counts: { seen: 1, deleted: 0 },
    nextCursor: expect.any(String),
  });
  expect(await blobs.has("raw/greenhouse:acme/run-a.ndjson.gz")).toBe(true);

  const first = await sweepRawPacks(blobs, { dryRun: false, limit: 1 });
  expect(first).toMatchObject({ counts: { seen: 1, deleted: 1 }, nextCursor: expect.any(String) });
  const second = await sweepRawPacks(blobs, {
    dryRun: false,
    limit: 1,
    cursor: first.nextCursor,
  });
  expect(second).toMatchObject({ counts: { seen: 1, deleted: 1 }, nextCursor: null });
  expect(await blobs.has("raw/greenhouse:acme/run-a.ndjson.gz")).toBe(false);
  expect(await blobs.has("raw/lever:other/run-b.ndjson.gz")).toBe(false);
  expect(await blobs.has(jdKey(hash("a")))).toBe(true);
});

it("sweeps scratch pages with a persisted cursor on real D1", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  await db.insert(schema.runs).values([
    {
      id: "run-a",
      sourceId: "greenhouse:acme",
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now - 3 * DAY,
      status: "complete",
    },
    {
      id: "run-b",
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
  await blobs.put("work/run-a/plan.json", new Uint8Array(3));
  await blobs.put("work/run-b/plan.json", new Uint8Array(4));
  await blobs.put("work/run-live/plan.json", new Uint8Array(5));
  const later = now + 2 * DAY;

  const first = await sweepScratch(db, blobs, later, { pages: 1, pageSize: 1 });
  expect(first).toMatchObject({ seen: 1, eligible: 1, deleted: 1, pages: 1 });
  expect(first.nextCursor).not.toBeNull();
  expect(await blobs.has("work/run-a/plan.json")).toBe(false);
  expect(await db.select().from(schema.scratchState)).toEqual([
    { id: 1, cursor: first.nextCursor },
  ]);

  const second = await sweepScratch(db, blobs, later, { pages: 1, pageSize: 1 });
  expect(second).toMatchObject({ seen: 1, eligible: 1, deleted: 1 });
  expect(second.nextCursor).not.toBeNull();
  expect(await blobs.has("work/run-b/plan.json")).toBe(false);
  expect(await db.select().from(schema.scratchState)).toEqual([
    { id: 1, cursor: second.nextCursor },
  ]);

  const third = await sweepScratch(db, blobs, later, { pages: 1, pageSize: 1 });
  expect(third).toMatchObject({ seen: 1, eligible: 0, deleted: 0, nextCursor: null });
  expect(await blobs.has("work/run-live/plan.json")).toBe(true);
  expect(await db.select().from(schema.scratchState)).toHaveLength(0);
});

it("applyJobs looks up blob_gc and valid references with json_each on real D1", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  const prepared = await prepareJob(
    {
      postingId: "p1",
      title: "Software Engineer",
      description: "Real D1 shared description.",
      locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
      compensation: [],
      experience: [],
      extras: {},
    },
    source,
    hash("a"),
  );
  await db.insert(schema.sources).values({
    id: source.id,
    platform: source.platform,
    key: source.key,
    company: source.company,
    companySlug: "acme",
    params: {},
  });
  for (const id of ["run-ref", "run-uploaded"])
    await db.insert(schema.runs).values({
      id,
      sourceId: source.id,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now,
      status: "running",
    });
  await blobs.put(jdKey(prepared.facts.jdHash), prepared.jd);

  // First posting writes a valid reference and takes one post-batch R2 HEAD.
  let applied: Awaited<ReturnType<typeof applyJobs>>;
  const firstCost = await measure(async () => {
    applied = await applyJobs(db, blobs, "run-ref", [prepared.facts], now, {
      uploaded: [prepared.facts.jdHash],
    });
  });
  expect(applied!).toMatchObject({ applied: 1, missingBlobs: [] });
  expect(firstCost.statements).toBeGreaterThan(0);

  // A referenced hash is trusted without an R2 HEAD.
  const referenced = {
    ...prepared.facts,
    postingId: "p2",
    sourceHash: hash("b"),
    dedupeKey: hash("c"),
  };
  const checked: string[] = [];
  const countingBlobs = {
    ...blobs,
    has: async (key: string) => {
      checked.push(key);
      return blobs.has(key);
    },
  };
  const reused = await applyJobs(db, countingBlobs, "run-uploaded", [referenced], now, {
    uploaded: [],
  });
  expect(reused).toMatchObject({ applied: 1, missingBlobs: [] });
  expect(checked).toEqual([]);

  // A hash queued in blob_gc is never trusted: it is HEAD-checked before and after the write.
  const run = await db
    .insert(schema.runs)
    .values({
      id: "run-queued",
      sourceId: source.id,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now,
      status: "running",
    })
    .returning({ id: schema.runs.id });
  expect(run).toHaveLength(1);
  await db.insert(schema.blobGc).values({
    hash: prepared.facts.jdHash,
    queuedAt: now - 2 * HOUR,
  });
  const queued = {
    ...prepared.facts,
    postingId: "p3",
    sourceHash: hash("d"),
    dedupeKey: hash("e"),
  };
  const second = await applyJobs(db, countingBlobs, "run-queued", [queued], now, {
    uploaded: [],
  });
  expect(second).toMatchObject({ applied: 1, missingBlobs: [] });
  expect(checked).toEqual([jdKey(prepared.facts.jdHash), jdKey(prepared.facts.jdHash)]);
});

it("updates a changed posting and regroups it on real D1 within the reduced statement budget", async () => {
  const { db, blobs } = metered();
  const now = Math.floor(Date.now() / 1000);
  const board = {
    id: "greenhouse:changed",
    platform: "greenhouse",
    key: "changed",
    company: "Acme",
    params: {},
  };
  const make = (postingId: string, description: string) =>
    prepareJob(
      {
        postingId,
        title: "Software Engineer",
        description,
        locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
        compensation: [],
        experience: [],
        extras: {},
      },
      board,
      hash("a"),
    );
  const a = await make("p1", "Shared description.");
  const b = await make("p2", "Shared description.");
  for (const job of [a, b]) await blobs.put(jdKey(job.facts.jdHash), job.jd);
  const body = (seenIds: string[]) => ({
    seenIds,
    listingComplete: true,
    detailsComplete: true,
    emptyIsAuthoritative: false,
    requests: 1,
    finishedAt: now,
    issues: [],
    boardNotFound: false,
    notModified: false,
    validator: null,
  });
  await startRun(
    db,
    {
      runId: "run-changed-01",
      source: board,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now,
    },
    now,
  );
  await applyJobs(db, blobs, "run-changed-01", [a.facts, b.facts], now, {
    uploaded: [a.facts.jdHash],
  });
  await finalize(db, "run-changed-01", body(["p1", "p2"]), now);

  // p2 changes description (new dedupe key) and is re-applied without leaving its old group.
  const moved = await prepareJob(
    {
      postingId: "p2",
      title: "Software Engineer",
      description: "Different description.",
      locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
      compensation: [],
      experience: [],
      extras: {},
    },
    board,
    hash("a"),
  );
  await blobs.put(jdKey(moved.facts.jdHash), moved.jd);
  await startRun(
    db,
    {
      runId: "run-changed-02",
      source: board,
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now + 1,
    },
    now + 1,
  );
  const applyCost = await measure(async () => {
    expect(
      await applyJobs(db, blobs, "run-changed-02", [moved.facts], now + 1, {
        uploaded: [moved.facts.jdHash],
      }),
    ).toMatchObject({ applied: 1, missingBlobs: [] });
  });
  expect(applyCost.statements).toBeLessThanOrEqual(8);
  const finalizeCost = await measure(async () => {
    expect(await finalize(db, "run-changed-02", body(["p1", "p2"]), now + 1)).toMatchObject({
      status: "complete",
      closureApplied: true,
    });
  });
  // 6 statements, plus the dup_of unlink for a row that left its group.
  expect(finalizeCost.statements).toBeLessThanOrEqual(7);
  const [p2] = await db.select().from(schema.jobs).where(eq(schema.jobs.postingId, "p2"));
  expect(p2).toMatchObject({ dupOf: null, updatedAt: now + 1 });
  expect(p2?.jdHash).toBe(moved.facts.jdHash);
});

it("prunes expired runs on real D1 through the started_at index", async () => {
  const { db } = metered();
  const now = Math.floor(Date.now() / 1000);
  for (const [id, age] of [
    ["old-a", 40],
    ["old-b", 35],
    ["recent-a", 10],
    ["recent-b", 1],
  ] as const)
    await db.insert(schema.runs).values({
      id,
      sourceId: "live",
      runnerId: "mac",
      collectorVersion: "t",
      startedAt: now - age * DAY,
      status: "complete",
    });

  let pruned: Awaited<ReturnType<typeof pruneRuns>>;
  const cost = await measure(async () => {
    pruned = await pruneRuns(db, now);
  });
  expect(pruned!).toEqual({ runs: 2 });
  expect(cost.statements).toBeGreaterThan(0);
  expect((await db.select().from(schema.runs)).map((row) => row.id).sort()).toEqual([
    "recent-a",
    "recent-b",
  ]);
});
