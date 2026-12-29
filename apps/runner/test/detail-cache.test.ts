import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDetailCache } from "../src/detail-cache.ts";

const temp = () => join(mkdtempSync(join(tmpdir(), "detail-cache-")), "details.sqlite");

describe("local detail cache", () => {
  it("returns a detail only under the listing key it was stored with", () => {
    const cache = openDetailCache(":memory:");
    cache.set("workday:a", "p1", "k1", { title: "Engineer", n: [1, 2] });
    expect(cache.get("workday:a", "p1", "k1")).toEqual({ title: "Engineer", n: [1, 2] });
    expect(cache.get("workday:a", "p1", "k2")).toBeUndefined();
    expect(cache.get("workday:b", "p1", "k1")).toBeUndefined();
    cache.set("workday:a", "p1", "k2", "html");
    expect(cache.get("workday:a", "p1", "k2")).toBe("html");
    expect(cache.stats().entries).toBe(1);
  });

  it("keeps only the board's listed postings and leaves other boards alone", () => {
    const cache = openDetailCache(":memory:");
    for (const id of ["p1", "p2", "p3"]) cache.set("workday:a", id, "k", { id });
    cache.set("workday:b", "p1", "k", { id: "b" });
    cache.retain("workday:a", ["p2"]);
    expect(cache.get("workday:a", "p1", "k")).toBeUndefined();
    expect(cache.get("workday:a", "p2", "k")).toEqual({ id: "p2" });
    expect(cache.get("workday:b", "p1", "k")).toEqual({ id: "b" });
    expect(cache.stats().entries).toBe(2);
  });

  it("persists across opens and shares the file between processes' connections", () => {
    const path = temp();
    const writer = openDetailCache(path);
    writer.set("s", "p", "k", { ok: true });
    const reader = openDetailCache(path);
    expect(reader.get("s", "p", "k")).toEqual({ ok: true });
    writer.close();
    reader.close();
    const again = openDetailCache(path);
    expect(again.get("s", "p", "k")).toEqual({ ok: true });
    again.close();
  });

  it("treats an unreadable row as a miss and warns once", () => {
    const path = temp();
    const warnings: string[] = [];
    const cache = openDetailCache(path, (m) => warnings.push(m));
    cache.set("s", "p", "k", { ok: true });
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE details SET detail = ?").run(new Uint8Array([1, 2, 3]));
    raw.close();
    expect(cache.get("s", "p", "k")).toBeUndefined();
    expect(cache.get("s", "p", "k")).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Detail cache read failed/);
    cache.close();
  });
});
