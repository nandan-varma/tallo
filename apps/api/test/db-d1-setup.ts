import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@cloudflare/workers-types";
import { installTestD1 } from "@tallo/db/testing";
import { afterAll, beforeEach } from "vitest";
import { getPlatformProxy } from "wrangler";

// Runs the packages/db test files against wrangler's local D1 (workerd, Drizzle's D1 driver), the same
// path production uses. One Miniflare instance per test file, reset between tests.

const MIGRATIONS = new URL("../../../packages/db/drizzle/", import.meta.url);
const proxy = await getPlatformProxy<{ DB: D1Database }>({
  configPath: fileURLToPath(new URL("../wrangler.json", import.meta.url)),
  persist: false,
});
let disposed = false;
const dispose = async () => {
  if (disposed) return;
  disposed = true;
  await proxy.dispose();
};
afterAll(dispose);

const { DB } = proxy.env;
const TABLES: string[] = [];
try {
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const statements = readFileSync(new URL(file, MIGRATIONS), "utf8")
      .split("--> statement-breakpoint")
      .filter((s) => s.trim());
    if (statements.length > 0) await DB.batch(statements.map((s) => DB.prepare(s)));
  }
  // Every application table, derived from the schema so a new migration cannot leave rows behind.
  const tables = await DB.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'jobs_fts%' ORDER BY name",
  ).all<{ name: string }>();
  TABLES.push(...tables.results.map((row) => row.name));
  installTestD1(DB);
} catch (error) {
  await dispose();
  throw error;
}

beforeEach(async () => {
  await DB.batch([
    ...TABLES.map((table) => DB.prepare(`DELETE FROM "${table}"`)),
    DB.prepare("DELETE FROM sqlite_sequence"),
  ]);
});
