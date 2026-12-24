import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as schema from "./schema.ts";

// biome-ignore lint/suspicious/noExplicitAny: D1 and the SQLite proxy differ only in their run-result type.
type AnyRunResult = any;

/**
 * D1 in production, a SQLite proxy in tests and tooling. Both are async and support `batch`
 * (D1 has no interactive transactions, so every multi-statement write goes through it).
 */
export type Db = BaseSQLiteDatabase<"async", AnyRunResult, typeof schema> & {
  batch(queries: readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]): Promise<unknown>;
};

/** Atomically run one or more statements. */
export const batch = (db: Db, statements: BatchItem<"sqlite">[]): Promise<unknown> =>
  db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);

/** Ids per statement: each list travels as one JSON param (see `jsonIds`). */
export const CHUNK = 2000;

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);
/** An id list as one bound JSON param, which sidesteps D1's 100-bound-parameter limit. */
export const jsonIds = (ids: readonly (string | number)[]) =>
  sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/**
 * Affected row count of a write. D1's `meta.changes` also counts rows touched by triggers (jobs has FTS
 * triggers, so a delete reports 3x its rows), so writes whose count matters use `.returning()` and their
 * returned rows are counted here. Plain D1 results still expose `meta.changes`; fail loudly if it lacks it.
 */
export function changedRows(result: unknown, label = "statement"): number {
  if (Array.isArray(result)) return result.length;
  const meta = (result as { meta?: { changes?: unknown } } | null)?.meta;
  if (!meta || typeof meta.changes !== "number")
    throw new Error(`D1 result for ${label} is missing meta.changes`);
  return meta.changes;
}
