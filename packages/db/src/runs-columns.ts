import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Core `runs` columns, shared by the migration schema and the insert view that omits the legacy raw-pack
 * columns kept for the deployed API during this release.
 */
export const runColumns = () => ({
  id: text().primaryKey(),
  sourceId: text("source_id").notNull(),
  runnerId: text("runner_id").notNull(),
  collectorVersion: text("collector_version").notNull(),
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  status: text({ enum: ["running", "complete", "partial"] }).notNull(),
  requests: integer(),
  seen: integer(),
  added: integer().notNull().default(0),
  changed: integer().notNull().default(0),
  closed: integer(),
  reopened: integer(),
  issues: text({ mode: "json" }).$type<
    { code: string; message: string; url?: string; postingId?: string }[]
  >(),
});

/**
 * Insert-only view of `runs` without the legacy `raw_key`/`raw_uploaded` columns. Those columns remain in the
 * migration schema for the deployed API; this release's writes rely on their DB defaults and never name them.
 */
export const runsInsert = sqliteTable("runs", runColumns());
