import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { companiesQuery, schema, variantsQuery } from "../src/index.ts";
import { referencedQuery } from "../src/references.ts";
import { queryPlan, testDb } from "../src/testing.ts";

/** A plan step that reads a whole table. Any of these on a public read is the cost the index work removes. */
const scans = (plan: string[]) => plan.filter((step) => /^SCAN\b/.test(step));

describe("query plans", () => {
  it("keeps only the jobs indexes its queries need", async () => {
    const db = testDb();
    const rows = await db
      .select({ name: sql<string>`name` })
      .from(sql`sqlite_master`)
      .where(sql`type = 'index' AND tbl_name = 'jobs' AND name NOT LIKE 'sqlite_%'`)
      .orderBy(sql`name`);
    expect(rows.map((row) => row.name)).toEqual([
      "jobs_closed_idx",
      "jobs_dedupe_idx",
      "jobs_dup_of_idx",
      "jobs_jd_hash_idx",
      "jobs_source_posting_idx",
      "jobs_updated_idx",
    ]);
  });

  it("a description reference check probes jobs_jd_hash_idx per hash, never reading every sharing row", async () => {
    const db = testDb();
    const plan = await queryPlan(
      db,
      referencedQuery(["a".repeat(64), "b".repeat(64)], sql`${schema.jobs.sourceHash} != ''`),
    );

    expect(plan.filter((step) => /^SCAN jobs\b/.test(step))).toEqual([]);
    // EXISTS: the seek stops at the first referencing row.
    expect(plan).toContain("SEARCH jobs EXISTS USING INDEX jobs_jd_hash_idx (jd_hash=?)");
  });

  it("listVariants seeks the canonical row and its siblings by index, never a scan", async () => {
    const db = testDb();
    const plan = await queryPlan(db, variantsQuery(db, { id: 7, dupOf: null }));

    expect(scans(plan)).toEqual([]);
    expect(plan).toContain("SEARCH jobs USING INTEGER PRIMARY KEY (rowid=?)");
    expect(plan.join("\n")).toContain("SEARCH jobs USING INDEX jobs_dup_of_idx (dup_of=?)");
  });

  it("the companies prefix range is an index seek on lower(name)", async () => {
    const db = testDb();
    const plan = await queryPlan(db, companiesQuery(db, { prefix: "goo", limit: 10 }));

    expect(scans(plan)).toEqual([]);
    expect(plan.join("\n")).toContain("USING INDEX companies_lower_name_idx");
  });
});
