import { prepareJob } from "@tallo/catalog";
import type { MappedJob, SourceConfig } from "@tallo/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { applyJobs, finalize, jdKey, memoryBlobs, schema, syncRun } from "../src/index.ts";
import { testDb, writeCost } from "../src/testing.ts";

// A version bump re-maps a board once: a board not last mapped with the run's versions gets every listed posting back
// as changed, and apply writes only the rows whose content changed. Rows the re-map did not reach are re-mapped when
// they are next listed, never skipped.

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

const mapped = (id: string, title: string): MappedJob => ({
  postingId: id,
  title,
  description: `Build things ${id}`,
  locations: [{ text: "Austin, TX", countryCode: "US", primary: true }],
  compensation: [],
  experience: [],
  extras: {},
});

interface Sync {
  /** Title each posting maps to under this version. */
  titleOf?: (id: string) => string;
  /** Listed posting ids (all share one fingerprint hash). */
  listed?: string[];
  listingComplete?: boolean;
  /** Changed postings the collector fails to apply. */
  fail?: string[];
  /** A collector from before map versions: no `mapVersion`. */
  noVersion?: boolean;
}

/** One run: start with the listing, apply what the server asks for (minus `fail`), finalize. */
async function sync(mapVersion: string, opts: Sync = {}) {
  const { titleOf = (id) => `Engineer ${id}`, listed = ["p1", "p2"], fail = [] } = opts;
  const finish = {
    listingComplete: opts.listingComplete ?? true,
    detailsComplete: fail.length === 0,
    emptyIsAuthoritative: false,
    requests: 1,
    finishedAt: T + n,
    issues: [],
    boardNotFound: false,
    notModified: false,
    ...(opts.noVersion ? {} : { mapVersion }),
    ...(fail.length ? { unappliedIds: fail } : {}),
  };
  const runId = `run-${++n}`;
  const run = { runId, source, runnerId: "mac", collectorVersion: "t", startedAt: T + n };
  const postings = listed.map((id) => ({ id, hash: H }));
  const started = await syncRun(db, { run, finish, postings }, T + n);
  if (started.finalized) return { changed: [] as string[], rowsWritten: 0 };
  const applied = started.changed.filter((id) => !fail.includes(id));
  const prepared = await Promise.all(
    applied.map((id) => prepareJob(mapped(id, titleOf(id)), source, H)),
  );
  for (const p of prepared) await blobs.put(jdKey(p.facts.jdHash), p.jd);
  const before = writeCost(db).rows;
  await applyJobs(
    db,
    blobs,
    runId,
    prepared.map((p) => p.facts),
    T + n,
    { uploaded: prepared.map((p) => p.facts.jdHash) },
  );
  const rowsWritten = writeCost(db).rows - before;
  await finalize(db, runId, { seenIds: listed, ...finish }, T + n);
  return { changed: started.changed, rowsWritten };
}

const recorded = async () =>
  (await db.select().from(schema.sources).where(eq(schema.sources.id, source.id)))[0]?.mapVersion;
const titles = async () =>
  Object.fromEntries(
    (
      await db.select({ id: schema.jobs.postingId, title: schema.jobs.title }).from(schema.jobs)
    ).map((r) => [r.id, r.title]),
  );
const senior = (id: string) => `Senior ${id}`;

describe("map version", () => {
  it("records the versions of a run and diffs by hash while they hold", async () => {
    expect((await sync("5.4")).changed).toEqual(["p1", "p2"]);
    expect(await recorded()).toBe("5.4");
    expect((await sync("5.4")).changed).toEqual([]);
  });

  it("re-maps every listed posting once after a bump, writing only rows whose content changed", async () => {
    await sync("5.4");
    const bumped = await sync("6.4", {
      titleOf: (id) => (id === "p1" ? senior(id) : `Engineer ${id}`),
    });
    expect(bumped.changed).toEqual(["p1", "p2"]);
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Engineer p2" });
    expect(await recorded()).toBe("6.4");
    expect((await sync("6.4")).changed).toEqual([]);
  });

  it("writes no job row for a bump that maps every posting the same", async () => {
    await sync("5.4");
    const bumped = await sync("6.4");
    expect(bumped.changed).toEqual(["p1", "p2"]);
    // The run's own counter only.
    expect(bumped.rowsWritten).toBe(1);
  });

  it("re-maps a posting the bump run could not apply, and only it, on the next run", async () => {
    await sync("5.4");
    await sync("6.4", { titleOf: senior, fail: ["p2"] });
    expect(await recorded()).toBe("6.4");
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Engineer p2" });
    expect((await sync("6.4", { titleOf: senior })).changed).toEqual(["p2"]);
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Senior p2" });
  });

  it("re-maps an open posting an incomplete bump run did not list when it is listed again", async () => {
    await sync("5.4");
    await sync("6.4", { titleOf: senior, listed: ["p1"], listingComplete: false });
    expect(await recorded()).toBe("6.4");
    expect((await sync("6.4", { titleOf: senior })).changed).toEqual(["p2"]);
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Senior p2" });
  });

  it("re-maps a closed posting that is listed again", async () => {
    await sync("5.4");
    await sync("5.4", { listed: ["p1"] });
    await sync("5.4", { listed: ["p1"] });
    const [closed] = await db
      .select({ closedAt: schema.jobs.closedAt })
      .from(schema.jobs)
      .where(eq(schema.jobs.postingId, "p2"));
    expect(closed?.closedAt).not.toBeNull();
    await sync("6.4", { titleOf: senior, listed: ["p1"] });
    expect((await sync("6.4", { titleOf: senior })).changed).toEqual(["p2"]);
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Senior p2" });
  });

  it("keeps a listed closed posting closed until it is applied", async () => {
    await sync("5.4");
    await sync("5.4", { listed: ["p1"] });
    await sync("5.4", { listed: ["p1"] });
    await sync("6.4", { titleOf: senior, fail: ["p2"] });
    const closedAt = async () =>
      (
        await db
          .select({ closedAt: schema.jobs.closedAt })
          .from(schema.jobs)
          .where(eq(schema.jobs.postingId, "p2"))
      )[0]?.closedAt;
    expect(await closedAt()).not.toBeNull();
    expect((await sync("6.4", { titleOf: senior })).changed).toEqual(["p2"]);
    expect(await closedAt()).toBeNull();
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Senior p2" });
  });

  it("treats a board with no recorded versions as not mapped with the run's", async () => {
    // A run that applied postings but recorded no version (an old collector) leaves current hashes and no version.
    await sync("5.4", { noVersion: true });
    expect(await recorded()).toBeNull();
    expect((await sync("6.4", { titleOf: senior })).changed).toEqual(["p1", "p2"]);
    expect(await titles()).toEqual({ p1: "Senior p1", p2: "Senior p2" });
  });

  it("diffs a collector that sends no versions by hash alone and keeps the recorded versions", async () => {
    await sync("5.4");
    expect((await sync("5.4", { noVersion: true })).changed).toEqual([]);
    expect(await recorded()).toBe("5.4");
  });
});
