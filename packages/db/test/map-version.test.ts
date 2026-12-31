import { prepareJob } from "@tallo/catalog";
import type { MappedJob, SourceConfig } from "@tallo/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { applyJobs, finalize, jdKey, memoryBlobs, schema, syncRun } from "../src/index.ts";
import { testDb, writeCost } from "../src/testing.ts";

// A version bump re-maps a board once: the board's recorded versions differ, so every listed posting comes back as
// changed, and apply writes only the rows whose content changed. Unchanged sources stay unwritten.

const source: SourceConfig = {
  id: "greenhouse:acme",
  platform: "greenhouse",
  key: "acme",
  company: "Acme Corp",
  params: {},
};
const T = 1_800_000_000;
const H = "a".repeat(64);
let db: ReturnType<typeof testDb>;
let blobs: ReturnType<typeof memoryBlobs>;
let n = 0;

beforeEach(() => {
  db = testDb();
  blobs = memoryBlobs();
  n = 0;
});

const mapped = (id: string, title = `Engineer ${id}`): MappedJob => ({
  postingId: `p${id}`,
  title,
  description: `Build things ${id}`,
  locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
  compensation: [],
  experience: [],
  extras: {},
});
const finish = (mapVersion: string, over = {}) => ({
  listingComplete: true,
  detailsComplete: true,
  emptyIsAuthoritative: false,
  requests: 1,
  finishedAt: T,
  issues: [],
  boardNotFound: false,
  notModified: false,
  mapVersion,
  ...over,
});
const listing = [
  { id: "p1", hash: H },
  { id: "p2", hash: H },
];

/** Start a run with the listing; apply what it asks for (mapped by `titleOf`) and finalize it. */
async function sync(mapVersion: string, titleOf = (id: string) => `Engineer ${id}`, over = {}) {
  const runId = `run-${++n}`;
  const run = { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: T };
  const started = await syncRun(
    db,
    { run, finish: finish(mapVersion, over), postings: listing },
    T,
  );
  if (started.finalized) return { changed: [] as string[], rowsWritten: 0 };
  const prepared = await Promise.all(
    started.changed.map((id) => prepareJob(mapped(id.slice(1), titleOf(id)), source, H)),
  );
  for (const p of prepared) await blobs.put(jdKey(p.facts.jdHash), p.jd);
  const before = writeCost(db).rows;
  await applyJobs(
    db,
    blobs,
    runId,
    prepared.map((p) => p.facts),
    T,
    { uploaded: prepared.map((p) => p.facts.jdHash) },
  );
  const rowsWritten = writeCost(db).rows - before;
  await finalize(db, runId, { seenIds: ["p1", "p2"], ...finish(mapVersion, over) }, T);
  return { changed: started.changed, rowsWritten };
}

const recorded = async () =>
  (await db.select().from(schema.sources).where(eq(schema.sources.id, source.id)))[0]?.mapVersion;

describe("map version", () => {
  it("records the versions of a fully applied run and diffs as usual while they hold", async () => {
    expect((await sync("5.4")).changed).toEqual(["p1", "p2"]);
    expect(await recorded()).toBe("5.4");
    expect((await sync("5.4")).changed).toEqual([]);
  });

  it("re-maps every listed posting once after a bump, writing only the rows whose content changed", async () => {
    await sync("5.4");
    const bumped = await sync("6.4", (id) =>
      id === "p1" ? "Senior Engineer 1" : `Engineer ${id.slice(1)}`,
    );
    expect(bumped.changed).toEqual(["p1", "p2"]);
    expect(bumped.rowsWritten).toBeGreaterThan(0);
    const titles = await db
      .select({ id: schema.jobs.postingId, title: schema.jobs.title })
      .from(schema.jobs);
    expect(titles).toEqual(
      expect.arrayContaining([
        { id: "p1", title: "Senior Engineer 1" },
        { id: "p2", title: "Engineer 2" },
      ]),
    );
    expect(await recorded()).toBe("6.4");
    expect((await sync("6.4")).changed).toEqual([]);
  });

  it("writes nothing for a bump that maps every posting the same", async () => {
    await sync("5.4");
    const bumped = await sync("6.4");
    expect(bumped.changed).toEqual(["p1", "p2"]);
    // The run's own counter only: no job row is written.
    expect(bumped.rowsWritten).toBe(1);
  });

  it("keeps the old versions after a run that left a posting unapplied, so the next run re-maps again", async () => {
    await sync("5.4");
    await sync("6.4", undefined, { detailsComplete: false });
    expect(await recorded()).toBe("5.4");
    expect((await sync("6.4")).changed).toEqual(["p1", "p2"]);
    expect(await recorded()).toBe("6.4");
  });
});
