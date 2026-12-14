import { describe, expect, it } from "vitest";
import { runCompaction } from "../src/compactor.ts";
import { writeLanding } from "../src/landing.ts";
import { silentLogger } from "../src/logger.ts";
import { readParquet, writeParquet } from "../src/parquet.ts";
import type { Row } from "../src/schema.ts";
import { MemoryObjects } from "./helpers.ts";

const posting = (id: string, collectedAt: number, hash: string): Row => ({
  platform: "lever",
  date: "2026-12-14",
  source_id: "lever:beta",
  source_key: "beta",
  company: "Beta Labs",
  posting_id: id,
  run_id: "run-1",
  collected_at: collectedAt,
  source_hash: hash,
  dedupe_key: "d".repeat(64),
  jd_hash: "j".repeat(64),
  title: `Job ${id}`,
  url: null,
  apply_url: null,
  location_text: "London, UK",
  city: "London",
  region: null,
  country_code: null,
  work_mode: null,
  department: null,
  team: null,
  employment_type: null,
  requisition_id: null,
  posted_at: null,
  source_updated_at: null,
  expires_at: null,
  excerpt: "x",
  jd_bytes: 10,
  facts_json: "{}",
  raw_posting_json: "{}",
});

describe("compactor and parquet", () => {
  it("round-trips strings, integers, booleans and nulls through Parquet", async () => {
    const rows: Row[] = [
      {
        platform: "lever",
        date: "2026-12-14",
        source_id: "lever:beta",
        company: "Beta",
        run_id: "r1",
        started_at: 1765708800,
        finished_at: 1765708805,
        duration_ms: 5000,
        outcome: "complete",
        listing_complete: true,
        details_complete: true,
        not_modified: false,
        board_not_found: false,
        requests: 1,
        listed: 2,
        changed: 2,
        closed: null,
        reopened: null,
        issues_json: "[]",
      },
    ];
    const bytes = writeParquet("runs", rows);
    const read = await readParquet("runs", bytes);
    expect(read).toHaveLength(1);
    expect(read[0]).toMatchObject({
      run_id: "r1",
      started_at: 1765708800,
      listing_complete: true,
      not_modified: false,
      closed: null,
      outcome: "complete",
    });
  });

  it("merges landing batches into one raw part, dedupes and deletes processed landing objects", async () => {
    const objects = new MemoryObjects();
    const now = 1765708800;
    await writeLanding(objects, "landing", "2026-12-14", "lever", "postings", "a", [
      posting("p1", now, "a".repeat(64)),
      posting("p1", now, "a".repeat(64)),
    ]);
    await writeLanding(objects, "landing", "2026-12-14", "lever", "postings", "b", [
      posting("p2", now, "b".repeat(64)),
    ]);
    await writeLanding(objects, "landing", "2026-12-14", "lever", "observations", "a", [
      {
        platform: "lever",
        date: "2026-12-14",
        source_id: "lever:beta",
        posting_id: "p1",
        source_hash: "a".repeat(64),
        run_id: "r1",
        observed_at: now,
      },
    ]);
    const first = await runCompaction({
      objects,
      landingPrefix: "landing",
      rawPrefix: "raw",
      log: silentLogger,
    });
    expect(first.filesWritten).toBe(2);
    expect(first.landingDeleted).toBe(3);
    let raw = await readParquet(
      "postings",
      (await objects.get("raw/postings/platform=lever/date=2026-12-14/part-00000.parquet"))!,
    );
    expect(raw.map((r) => r.posting_id)).toEqual(["p1", "p2"]);

    const second = await runCompaction({
      objects,
      landingPrefix: "landing",
      rawPrefix: "raw",
      log: silentLogger,
    });
    expect(second.groups).toBe(0);

    await writeLanding(objects, "landing", "2026-12-14", "lever", "postings", "c", [
      posting("p3", now, "c".repeat(64)),
    ]);
    const third = await runCompaction({
      objects,
      landingPrefix: "landing",
      rawPrefix: "raw",
      log: silentLogger,
    });
    expect(third.rowsWritten).toBe(3);
    raw = await readParquet(
      "postings",
      (await objects.get("raw/postings/platform=lever/date=2026-12-14/part-00000.parquet"))!,
    );
    expect(raw.map((r) => r.posting_id)).toEqual(["p1", "p2", "p3"]);
  });

  it("ignores unknown landing keys while processing valid ones", async () => {
    const objects = new MemoryObjects();
    await objects.put("landing/README.txt", new Uint8Array([1, 2, 3]));
    await writeLanding(objects, "landing", "2026-12-14", "lever", "runs", "r1", [
      {
        platform: "lever",
        date: "2026-12-14",
        source_id: "lever:beta",
        company: "Beta",
        run_id: "r1",
        started_at: 1,
        finished_at: 2,
        duration_ms: 1000,
        outcome: "complete",
        listing_complete: true,
        details_complete: true,
        not_modified: false,
        board_not_found: false,
        requests: 1,
        listed: 1,
        changed: 0,
        closed: 0,
        reopened: 0,
        issues_json: "[]",
      },
    ]);
    const summary = await runCompaction({
      objects,
      landingPrefix: "landing",
      rawPrefix: "raw",
      log: silentLogger,
    });
    expect(summary.groups).toBe(1);
    expect(objects.keys()).toContain("landing/README.txt");
  });
});
