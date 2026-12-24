import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { schema, stripInferredFacts } from "../src/index.ts";
import { testDb, writeCost } from "../src/testing.ts";

const NOW = 2_000_000_000;
let db: ReturnType<typeof testDb>;
let n = 0;

beforeEach(() => {
  db = testDb();
  n = 0;
});

async function row(
  sourceId: string,
  facts: Record<string, unknown>,
  over: Partial<typeof schema.jobs.$inferInsert> = {},
): Promise<number> {
  const [inserted] = await db
    .insert(schema.jobs)
    .values({
      sourceId,
      postingId: `p${++n}`,
      company: "Acme",
      companySlug: "acme",
      title: `Engineer ${n}`,
      excerpt: "",
      jdHash: "a".repeat(64),
      jdBytes: 1,
      sourceHash: "b".repeat(64),
      facts,
      sortAt: NOW,
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...over,
    })
    .returning({ id: schema.jobs.id });
  return inserted!.id;
}

const stored = async (id: number) =>
  (
    await db
      .select({
        facts: schema.jobs.facts,
        updatedAt: schema.jobs.updatedAt,
        absentRuns: schema.jobs.absentRuns,
      })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, id))
  )[0]!;

describe("stripInferredFacts", () => {
  it("drops inferred values, removes stale inferred keys, previews and writes only changed rows", async () => {
    const mixed = await row("s1", {
      platform: "workday",
      locations: [{ text: "Austin, TX" }],
      compensation: [
        {
          min: 100000,
          max: 120000,
          currency: "USD",
          interval: "year",
          component: "base",
          inferred: true,
          text: "$100,000 - $120,000",
        },
        { min: 50, max: 60, currency: "USD", interval: "hour", component: "base" },
      ],
      experience: [
        { min: 5, unit: "years", kind: "required", inferred: true, text: "5 years" },
        { min: 1, unit: "years", kind: "preferred", inferred: false },
      ],
      extras: { note: "kept" },
    });
    const inferredOnly = await row("s1", {
      platform: "oraclecloud",
      locations: [],
      compensation: [],
      experience: [{ min: 3, unit: "years", kind: "required", inferred: true }],
      extras: {},
    });
    const missingCompensation = await row("s2", {
      platform: "lever",
      experience: [{ min: 2, unit: "years", kind: "required", inferred: true }],
      extras: { team: "core" },
    });
    const literalOnly = await row("s2", {
      platform: "greenhouse",
      locations: [],
      compensation: [{ min: 1, interval: "hour", component: "base" }],
      experience: [],
      extras: { inferred: true },
    });

    const before = writeCost(db);
    const preview = await stripInferredFacts(db, { dryRun: true });
    expect(preview).toEqual({ dryRun: true, scanned: 4, changed: 3, next: null });
    expect(writeCost(db)).toEqual(before);
    expect((await stored(mixed)).facts).toMatchObject({
      compensation: expect.arrayContaining([expect.objectContaining({ inferred: true })]),
    });

    const result = await stripInferredFacts(db, { sources: ["s1", "s2"] });
    expect(result).toEqual({ dryRun: false, scanned: 4, changed: 3, next: null });
    const cost = writeCost(db);
    expect(cost.rows - before.rows).toBe(3);
    expect(cost.indexEntries - before.indexEntries).toBe(0);

    expect((await stored(mixed)).facts).toEqual({
      platform: "workday",
      locations: [{ text: "Austin, TX" }],
      compensation: [{ min: 50, max: 60, currency: "USD", interval: "hour", component: "base" }],
      experience: [{ min: 1, unit: "years", kind: "preferred" }],
      extras: { note: "kept" },
    });
    expect((await stored(inferredOnly)).facts).toEqual({
      platform: "oraclecloud",
      locations: [],
      compensation: [],
      experience: [],
      extras: {},
    });
    expect((await stored(missingCompensation)).facts).toEqual({
      platform: "lever",
      experience: [],
      extras: { team: "core" },
    });
    expect((await stored(literalOnly)).facts).toEqual({
      platform: "greenhouse",
      locations: [],
      compensation: [{ min: 1, interval: "hour", component: "base" }],
      experience: [],
      extras: { inferred: true },
    });
    // Facts-only rewrites never bump updated_at or job counters.
    for (const id of [mixed, inferredOnly, missingCompensation, literalOnly])
      expect(await stored(id)).toMatchObject({ updatedAt: NOW, absentRuns: 0 });

    // Idempotent: the marker in `extras` is scanned again but rewritten only if a pay/experience entry carries it.
    const settled = writeCost(db);
    expect(await stripInferredFacts(db, { sources: ["s1", "s2"] })).toEqual({
      dryRun: false,
      scanned: 1,
      changed: 0,
      next: null,
    });
    expect(writeCost(db)).toEqual(settled);
  });

  it("pages by id and honors the source filter", async () => {
    const a = await row("s1", { experience: [{ min: 1, inferred: true }] });
    const b = await row("s2", { experience: [{ min: 2, inferred: true }] });
    const c = await row("s1", { experience: [{ min: 3, inferred: true }] });

    const first = await stripInferredFacts(db, { sources: ["s1"], limit: 1 });
    expect(first).toEqual({ dryRun: false, scanned: 1, changed: 1, next: a });
    expect((await stored(a)).facts.experience).toEqual([]);
    expect((await stored(b)).facts.experience).toEqual([{ min: 2, inferred: true }]);

    const second = await stripInferredFacts(db, { sources: ["s1"], after: first.next!, limit: 1 });
    expect(second).toEqual({ dryRun: false, scanned: 1, changed: 1, next: c });
    expect((await stored(c)).facts.experience).toEqual([]);

    const done = await stripInferredFacts(db, { sources: ["s1"], after: second.next!, limit: 1 });
    expect(done).toEqual({ dryRun: false, scanned: 0, changed: 0, next: null });
    // The other source's row is untouched.
    expect((await stored(b)).facts.experience).toEqual([{ min: 2, inferred: true }]);
  });
});
