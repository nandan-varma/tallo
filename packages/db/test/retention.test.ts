import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { pruneRuns, schema } from "../src/index.ts";
import { queryPlan, testDb } from "../src/testing.ts";

const DAY = 86400;
const T = 2_000_000_000;
let db: ReturnType<typeof testDb>;

beforeEach(() => {
  db = testDb();
});

async function run(
  id: string,
  startedAt: number,
  status: "complete" | "partial" | "running" = "complete",
) {
  await db.insert(schema.runs).values({
    id,
    sourceId: "a",
    runnerId: "mac",
    collectorVersion: "t",
    startedAt,
    status,
  });
}

describe("run retention", () => {
  it("finds expired history through runs_started_idx, not a scan of runs", async () => {
    const details = (
      await queryPlan(
        db,
        db
          .select({ id: schema.runs.id })
          .from(schema.runs)
          .where(sql`${schema.runs.startedAt} < ${T - 30 * DAY}`)
          .limit(1000),
      )
    ).join("\n");
    expect(details).toContain("runs_started_idx");
    expect(details).not.toMatch(/SCAN runs(?! USING)/);
  });

  it("deletes runs older than 30 days and keeps recent history", async () => {
    for (let i = 0; i < 50; i++) {
      await run(`old-${i}`, T - 31 * DAY - i);
      await run(`recent-${i}`, T - DAY - i);
    }
    expect(await pruneRuns(db, T)).toEqual({ runs: 50 });
    expect(await db.select().from(schema.runs)).toHaveLength(50);
    expect(await pruneRuns(db, T)).toEqual({ runs: 0 });
  });

  it("drains a backlog over bounded invocations", async () => {
    for (let i = 0; i < 1003; i++) await run(`run-${i}`, T - 40 * DAY + i);
    expect(await pruneRuns(db, T)).toEqual({ runs: 1000 });
    expect(await pruneRuns(db, T)).toEqual({ runs: 3 });
    expect(await db.select().from(schema.runs)).toHaveLength(0);
  });
});
