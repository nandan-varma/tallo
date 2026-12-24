import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareJob } from "@tallo/catalog";
import { jobFactsSchema } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { platforms } from "../src/index.ts";
import { fixtureCases } from "./map-fixtures.ts";

const ROOT = new URL("../../../", import.meta.url);
const SRC_ROOTS = ["packages/platforms/src", "packages/catalog/src"] as const;

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? tsFiles(path) : entry.name.endsWith(".ts") ? [path] : [];
  });
}

const read = (path: string) => readFileSync(path, "utf8");

describe("facts-only source guardrails", () => {
  it("forbids lenient date parsing in platforms and catalog", () => {
    const bad: string[] = [];
    for (const root of SRC_ROOTS) {
      for (const file of tsFiles(new URL(root, ROOT).pathname)) {
        const text = read(file);
        if (/Date\.parse\s*\(/.test(text)) bad.push(`${file}: Date.parse`);
        // `new Date(ms)` and `new Date(seconds * 1000)` are numeric; `new Date(Date.UTC(...))` is calendar math.
        for (const match of text.matchAll(/new Date\((?!Date\.UTC\(|ms\)|seconds \* 1000\))/g))
          bad.push(`${file}: new Date(${text.slice(match.index + 9, match.index + 40)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("forbids the removed text/guess helpers from coming back", () => {
    const bad: string[] = [];
    for (const root of SRC_ROOTS) {
      for (const file of tsFiles(new URL(root, ROOT).pathname)) {
        const text = read(file);
        for (const pattern of [/MODE_WORDS/g, /NEGATION/g, /SUSPICIOUS_CAPS/g, /\bamountOf\b/g])
          if (pattern.test(text)) bad.push(`${file}: ${pattern}`);
      }
    }
    const discover = read(new URL("apps/runner/src/discover.ts", ROOT).pathname);
    if (/\bnameOf\b/.test(discover)) bad.push("apps/runner/src/discover.ts: nameOf");
    expect(bad).toEqual([]);
  });

  it("keeps every platform map deterministic and free of inferred or synthesized fields", async () => {
    const cases = await fixtureCases();
    expect(new Set(cases.map((entry) => entry.platform))).toEqual(new Set(Object.keys(platforms)));
    for (const entry of cases) {
      const platform = platforms[entry.platform];
      if (!platform) throw new Error(`missing platform ${entry.platform}`);
      const first = platform.map(entry.posting, entry.source);
      const second = platform.map(entry.posting, entry.source);
      expect(first, entry.platform).toEqual(second);
      expect(JSON.stringify(first), entry.platform).toBe(JSON.stringify(second));
      expect(hasInferredKey(first), entry.platform).toBe(false);
      const prepared = await prepareJob(first, entry.source, "a".repeat(64));
      expect(jobFactsSchema.safeParse(prepared.facts).success, entry.platform).toBe(true);
    }
  });
});

function hasInferredKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasInferredKey);
  if (value && typeof value === "object")
    return Object.entries(value as Record<string, unknown>).some(
      ([key, entry]) => key === "inferred" || hasInferredKey(entry),
    );
  return false;
}
