import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { DETAIL_MAX_AGE_MS, type DetailCache } from "@tallo/collect";
import type { Json } from "@tallo/contracts";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Pages one prune hands back to the filesystem (4 KB each): bounded, so one big board never stalls the loop. */
const VACUUM_PAGES = 2000;
/** Table layout version (`PRAGMA user_version`). Another version is dropped and rebuilt: losing it costs a re-fetch. */
const SCHEMA = 1;

/** Where the runner keeps raw details: a cache macOS and the owner may clear at any time (the next run re-fetches). */
export const defaultCachePath = () =>
  process.env.TALLO_CACHE_PATH ?? join(homedir(), "Library/Caches/tallo/details.sqlite");

export interface LocalDetailCache extends DetailCache {
  /** Entries and stored (compressed) bytes. */
  stats(): { entries: number; bytes: number };
  close(): void;
}

/**
 * The detail cache in one local SQLite file (`node:sqlite`; gzip on libuv's pool via `node:zlib`). WAL lets the sweep
 * and the app's one-board syncs share it; a busy writer waits up to 5 s. A complete listing drops the board's closed
 * postings, and a bounded incremental vacuum hands freed pages back, so the file holds about the open postings of
 * detail platforms. An entry older than `DETAIL_MAX_AGE_MS` is a miss. A cache failure never fails a run: the cache
 * is skipped (cannot open) or that posting is fetched as if uncached, and the first failure is reported via `warn`.
 */
export function openDetailCache(
  path = defaultCachePath(),
  warn: (message: string) => void = console.warn,
  now: () => number = Date.now,
): LocalDetailCache | undefined {
  let db: DatabaseSync | undefined;
  try {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    db = new DatabaseSync(path, { timeout: 5000 });
    db.exec(
      "PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
    );
    const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version !== SCHEMA) db.exec("DROP TABLE IF EXISTS details; VACUUM;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS details (
        source_id TEXT NOT NULL,
        posting_id TEXT NOT NULL,
        key TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        detail BLOB NOT NULL,
        PRIMARY KEY (source_id, posting_id)
      ) WITHOUT ROWID;
      PRAGMA user_version = ${SCHEMA};
    `);
    return withStatements(db, path, warn, now);
  } catch (error) {
    db?.close();
    warn(`Detail cache unavailable, collecting without it (${path}): ${String(error)}`);
    return undefined;
  }
}

function withStatements(
  db: DatabaseSync,
  path: string,
  warn: (message: string) => void,
  now: () => number,
): LocalDetailCache {
  const get = db.prepare(
    "SELECT detail FROM details WHERE source_id = ? AND posting_id = ? AND key = ? AND fetched_at >= ?",
  );
  const set = db.prepare(
    "INSERT INTO details (source_id, posting_id, key, fetched_at, detail) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET key = excluded.key, fetched_at = excluded.fetched_at, detail = excluded.detail",
  );
  const retain = db.prepare(
    "DELETE FROM details WHERE source_id = ? AND posting_id NOT IN (SELECT value FROM json_each(?))",
  );
  const stats = db.prepare(
    "SELECT count(*) AS entries, coalesce(sum(length(detail)), 0) AS bytes FROM details",
  );
  let warned = false;
  const failed = (what: string, error: unknown) => {
    if (!warned) warn(`Detail cache ${what} failed (${path}): ${String(error)}`);
    warned = true;
  };
  return {
    async get(sourceId, postingId, key) {
      try {
        const row = get.get(sourceId, postingId, key, now() - DETAIL_MAX_AGE_MS) as
          | { detail: Uint8Array }
          | undefined;
        return row
          ? (JSON.parse((await gunzipAsync(row.detail)).toString("utf8")) as Json)
          : undefined;
      } catch (error) {
        failed("read", error);
        return undefined;
      }
    },
    async set(sourceId, postingId, key, detail) {
      try {
        set.run(sourceId, postingId, key, now(), await gzipAsync(JSON.stringify(detail)));
      } catch (error) {
        failed("write", error);
      }
    },
    retain(sourceId, postingIds) {
      try {
        if (retain.run(sourceId, JSON.stringify(postingIds)).changes)
          db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
      } catch (error) {
        failed("prune", error);
      }
    },
    stats() {
      const row = stats.get() as { entries: number; bytes: number };
      return { entries: Number(row.entries), bytes: Number(row.bytes) };
    },
    close() {
      db.close();
    },
  };
}
