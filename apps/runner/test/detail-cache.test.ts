import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DETAIL_MAX_AGE_MS } from "@tallo/collect";
import { describe, expect, it } from "vitest";
import { openDetailCache } from "../src/detail-cache.ts";

const temp = () => join(mkdtempSync(join(tmpdir(), "detail-cache-")), "details.sqlite");
const open = (...args: Parameters<typeof openDetailCache>) => {
  const cache = openDetailCache(...args);
  if (!cache) throw new Error("cache did not open");
  return cache;
};

describe("local detail cache", () => {
  it("returns a detail only under the listing key it was stored with", async () => {
    const cache = open(":memory:");
    await cache.set("workday:a", "p1", "k1", { title: "Engineer", n: [1, 2] });
    expect(await cache.get("workday:a", "p1", "k1")).toEqual({ title: "Engineer", n: [1, 2] });
    expect(await cache.get("workday:a", "p1", "k2")).toBeUndefined();
    expect(await cache.get("workday:b", "p1", "k1")).toBeUndefined();
    await cache.set("workday:a", "p1", "k2", "html");
    expect(await cache.get("workday:a", "p1", "k2")).toBe("html");
    expect(cache.stats().entries).toBe(1);
  });

  it("stops serving an entry once it is older than the max age", async () => {
    let t = 1_000_000_000_000;
    const cache = open(":memory:", undefined, () => t);
    await cache.set("fedex:fedex", "p1", "k", { ok: true });
    t += DETAIL_MAX_AGE_MS;
    expect(await cache.get("fedex:fedex", "p1", "k")).toEqual({ ok: true });
    t += 1;
    expect(await cache.get("fedex:fedex", "p1", "k")).toBeUndefined();
  });

  it("keeps only the board's listed postings and leaves other boards alone", async () => {
    const cache = open(":memory:");
    for (const id of ["p1", "p2", "p3"]) await cache.set("workday:a", id, "k", { id });
    await cache.set("workday:b", "p1", "k", { id: "b" });
    cache.retain("workday:a", ["p2"]);
    expect(await cache.get("workday:a", "p1", "k")).toBeUndefined();
    expect(await cache.get("workday:a", "p2", "k")).toEqual({ id: "p2" });
    expect(await cache.get("workday:b", "p1", "k")).toEqual({ id: "b" });
    expect(cache.stats().entries).toBe(2);
  });

  it("persists across opens and shares the file between connections", async () => {
    const path = temp();
    const writer = open(path);
    await writer.set("s", "p", "k", { ok: true });
    const reader = open(path);
    expect(await reader.get("s", "p", "k")).toEqual({ ok: true });
    writer.close();
    reader.close();
    const again = open(path);
    expect(await again.get("s", "p", "k")).toEqual({ ok: true });
    again.close();
  });

  it("treats an unreadable row as a miss and warns once", async () => {
    const path = temp();
    const warnings: string[] = [];
    const cache = open(path, (m) => warnings.push(m));
    await cache.set("s", "p", "k", { ok: true });
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE details SET detail = ?").run(new Uint8Array([1, 2, 3]));
    raw.close();
    expect(await cache.get("s", "p", "k")).toBeUndefined();
    expect(await cache.get("s", "p", "k")).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Detail cache read failed/);
    cache.close();
  });

  it("rebuilds a cache file left by another table layout", async () => {
    const path = temp();
    const old = new DatabaseSync(path);
    old.exec(
      "CREATE TABLE details (source_id TEXT, posting_id TEXT, key TEXT, detail BLOB, PRIMARY KEY (source_id, posting_id))",
    );
    old.close();
    const warnings: string[] = [];
    const cache = open(path, (m) => warnings.push(m));
    await cache.set("s", "p", "k", { ok: true });
    expect(await cache.get("s", "p", "k")).toEqual({ ok: true });
    expect(warnings).toEqual([]);
    cache.close();
  });

  it("returns no cache, with a warning, when the file cannot be opened", () => {
    const dir = mkdtempSync(join(tmpdir(), "detail-cache-"));
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    const warnings: string[] = [];
    expect(
      openDetailCache(join(blocker, "details.sqlite"), (m) => warnings.push(m)),
    ).toBeUndefined();
    expect(warnings[0]).toMatch(/Detail cache unavailable/);
  });
});
