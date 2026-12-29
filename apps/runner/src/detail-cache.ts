import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import type { DetailCache } from "@tallo/collect";
import type { Json } from "@tallo/contracts";

/** Where the runner keeps raw details: a cache macOS and the owner may clear at any time (the next run re-fetches). */
export const defaultCachePath = () =>
  process.env.TALLO_CACHE_PATH ?? join(homedir(), "Library/Caches/tallo/details.sqlite");

export interface LocalDetailCache extends DetailCache {
  /** Entries and stored (compressed) bytes. */
  stats(): { entries: number; bytes: number };
  close(): void;
}

/**
 * The detail cache in one local SQLite file (`node:sqlite`, gzip via `node:zlib`). WAL lets the sweep and the app's
 * one-board syncs share it; a busy writer waits up to 5 s. A complete listing drops the board's closed postings, and
 * incremental vacuum hands the freed pages back, so the file holds about the open postings of detail platforms.
 * A cache failure (unreadable row, full disk) never fails a run: that posting is fetched as if uncached, and the first
 * failure is reported through `warn`.
 */
export function openDetailCache(
  path = defaultCachePath(),
  warn: (message: string) => void = console.warn,
): LocalDetailCache {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS details (
      source_id TEXT NOT NULL,
      posting_id TEXT NOT NULL,
      key TEXT NOT NULL,
      detail BLOB NOT NULL,
      PRIMARY KEY (source_id, posting_id)
    ) WITHOUT ROWID;
  `);
  const get = db.prepare(
    "SELECT detail FROM details WHERE source_id = ? AND posting_id = ? AND key = ?",
  );
  const set = db.prepare(
    "INSERT INTO details (source_id, posting_id, key, detail) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET key = excluded.key, detail = excluded.detail",
  );
  const retain = db.prepare(
    "DELETE FROM details WHERE source_id = ? AND posting_id NOT IN (SELECT value FROM json_each(?))",
  );
  const stats = db.prepare(
    "SELECT count(*) AS entries, coalesce(sum(length(detail)), 0) AS bytes FROM details",
  );
  let warned = false;
  const safely = <T>(what: string, run: () => T): T | undefined => {
    try {
      return run();
    } catch (error) {
      if (!warned) warn(`Detail cache ${what} failed (${path}): ${String(error)}`);
      warned = true;
      return undefined;
    }
  };
  return {
    get: (sourceId, postingId, key) =>
      safely("read", () => {
        const row = get.get(sourceId, postingId, key) as { detail: Uint8Array } | undefined;
        return row ? (JSON.parse(gunzipSync(row.detail).toString("utf8")) as Json) : undefined;
      }),
    set: (sourceId, postingId, key, detail) =>
      void safely("write", () =>
        set.run(sourceId, postingId, key, gzipSync(JSON.stringify(detail))),
      ),
    retain: (sourceId, postingIds) =>
      void safely("prune", () => {
        if (retain.run(sourceId, JSON.stringify(postingIds)).changes)
          db.exec("PRAGMA incremental_vacuum");
      }),
    stats() {
      const row = stats.get() as { entries: number; bytes: number };
      return { entries: Number(row.entries), bytes: Number(row.bytes) };
    },
    close() {
      db.close();
    },
  };
}
