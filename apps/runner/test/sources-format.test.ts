import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// `tallo discover --write` rewrites a whole platform file in this one form; any other layout turns its next write
// into a whole-file diff.

const dir = new URL("../../../sources/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "hot.json");

describe("sources/*.json", () => {
  it.each(files)("%s is sorted by key in the form discover writes", (file) => {
    const text = readFileSync(new URL(file, dir), "utf8");
    const entries = JSON.parse(text) as { key: string }[];
    const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    expect(text).toBe(`${JSON.stringify(sorted, null, 2)}\n`);
  });
});
