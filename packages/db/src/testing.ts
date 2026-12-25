import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import { drizzle as drizzleProxy } from "drizzle-orm/sqlite-proxy";
import type { Db } from "./db.ts";

export { startRun } from "./ingest/start.ts";

import { type D1Like, meterD1 } from "./meter.ts";
import { ftsQuery, payOf, summary, visibleJobs } from "./queries.ts";
import * as schema from "./schema.ts";
import { jobs } from "./schema.ts";

const MIGRATIONS = new URL("../drizzle/", import.meta.url);

/**
 * Write cost as D1 bills it, approximately. On the in-memory SQLite driver `rows` counts every row changed,
 * triggers included (SQLite's total_changes), and `indexEntries` counts index b-tree entries written (changed
 * rows x indexes the statement opens for writing, read from EXPLAIN). On the real local D1 driver `rows` is
 * D1's `meta.changes` and `indexEntries` its `meta.rows_written - meta.changes` (D1 bills index writes too).
 */
export interface WriteCost {
  rows: number;
  indexEntries: number;
}

const costs = new WeakMap<Db, WriteCost>();
const reads = new WeakMap<Db, { rows: number; queries: number }>();
const engines = new WeakMap<Db, DatabaseSync>();

interface D1Meta {
  changes?: unknown;
  rows_written?: unknown;
}

interface D1ResultLike {
  results?: unknown[];
  meta?: D1Meta;
}

interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all(): Promise<D1ResultLike>;
  run(): Promise<D1ResultLike>;
  first(column?: string): Promise<unknown>;
  raw(options?: unknown): Promise<unknown[]>;
}

interface D1BindingLike {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<D1ResultLike[]>;
}

const D1_BINDINGS = new WeakMap<Db, D1BindingLike>();
const D1_STATE = Symbol.for("tallo.db.testD1");
interface TestD1State {
  binding: D1BindingLike;
}
const stateOf = () => (globalThis as unknown as Record<symbol, TestD1State | undefined>)[D1_STATE];

/**
 * Installs the real local D1 binding `testDb()` returns in the `d1-db` vitest project. The setup file calls
 * this before the test files load; the unit project never does, so it keeps the in-memory SQLite driver.
 */
export function installTestD1(binding: unknown): void {
  const candidate = binding as Partial<D1BindingLike> | null;
  if (typeof candidate?.prepare !== "function" || typeof candidate.batch !== "function")
    throw new Error("installTestD1 needs a D1 binding (prepare + batch)");
  (globalThis as unknown as Record<symbol, TestD1State | undefined>)[D1_STATE] = {
    binding: candidate as D1BindingLike,
  };
}

const WRITE_SQL = /^\s*(?:insert|update|delete|replace)\b/i;
const REAL = Symbol("realStatement");
const SQL_TEXT = Symbol("statementSql");
type TrackedStatement = D1StatementLike & {
  [REAL]?: () => D1StatementLike;
  [SQL_TEXT]?: string;
};

function recordWrite(cost: WriteCost, result: D1ResultLike | undefined) {
  const changes = result?.meta?.changes;
  const written = result?.meta?.rows_written;
  if (typeof changes !== "number" || typeof written !== "number")
    throw new Error("D1 write result is missing meta.changes or meta.rows_written");
  cost.rows += changes;
  cost.indexEntries += Math.max(0, written - changes);
}

function recordRead(read: { rows: number; queries: number }, rows: number) {
  read.rows += rows;
  read.queries += 1;
}

/** A D1 binding that accumulates the same approximate write/read counters the SQLite proxy harness does. */
function trackedBinding(
  binding: D1BindingLike,
  cost: WriteCost,
  read: { rows: number; queries: number },
): D1Like {
  const statement = (query: string, values: unknown[]): TrackedStatement => {
    const write = WRITE_SQL.test(query);
    const real = () => binding.prepare(query).bind(...values);
    return {
      bind: (...more: unknown[]) => statement(query, [...values, ...more]),
      all: async () => {
        const result = await real().all();
        if (write) recordWrite(cost, result);
        else recordRead(read, result.results?.length ?? 0);
        return result;
      },
      run: async () => {
        const result = await real().run();
        if (write) recordWrite(cost, result);
        return result;
      },
      first: async (column?: string) => {
        const row = await (column === undefined ? real().first() : real().first(column));
        if (!write) recordRead(read, row === null || row === undefined ? 0 : 1);
        return row;
      },
      raw: async (options?: unknown) => {
        const rows = await real().raw(options);
        if (!write) recordRead(read, rows.length);
        return rows;
      },
      [REAL]: real,
      [SQL_TEXT]: query,
    };
  };
  return {
    prepare: (query: string) => statement(query, []),
    batch: async (statements: D1StatementLike[]) => {
      const tracked = statements as TrackedStatement[];
      const results = await binding.batch(tracked.map((s) => s[REAL]?.() ?? s));
      results.forEach((result, i) => {
        if (WRITE_SQL.test(tracked[i]?.[SQL_TEXT] ?? "")) recordWrite(cost, result);
        else recordRead(read, result?.results?.length ?? 0);
      });
      return results;
    },
  } as D1Like;
}

/** Plain D1-shaped wrapper used by tests that wrap the binding themselves (parameter-limit checks). */
function d1Facade(binding: D1BindingLike): unknown {
  const make = (query: string, values: unknown[] = []): Record<PropertyKey, unknown> => {
    const real = () => binding.prepare(query).bind(...values);
    return {
      bind: (...more: unknown[]) => make(query, [...values, ...more]),
      all: async () => real().all(),
      run: async () => real().run(),
      first: async (column?: string) =>
        column === undefined ? real().first() : real().first(column),
      raw: async (options?: unknown) => real().raw(options),
      [REAL]: real,
    };
  };
  return {
    prepare: (query: string) => make(query),
    batch: async (statements: Record<PropertyKey, unknown>[]) => {
      const reals = statements.map((s) => {
        const real = s[REAL] as (() => D1StatementLike) | undefined;
        return (real ? real() : s) as D1StatementLike;
      });
      return binding.batch(reals);
    },
  };
}

/**
 * A D1-shaped binding over the same in-memory SQLite as `db`: what drizzle's D1 driver talks to in production (`all`,
 * `run`, `first`, `raw`, `batch`, with D1's `meta`). The meta here is an approximation (rows returned count as rows
 * read; changes count as rows written), enough to test the plumbing. Tests only.
 */
export function d1Like(db: Db): unknown {
  const d1 = D1_BINDINGS.get(db);
  if (d1) return d1Facade(d1);
  const engine = engines.get(db);
  if (!engine) throw new Error("d1Like needs a db from testDb()");
  const statement = (sql: string, values: unknown[]): Record<string, unknown> => ({
    bind: (...more: unknown[]) => statement(sql, [...values, ...more]),
    all: async () => {
      const results = engine.prepare(sql).all(...(values as never[]));
      return { results, success: true, meta: { rows_read: results.length, rows_written: 0 } };
    },
    run: async () => {
      const { changes } = engine.prepare(sql).run(...(values as never[]));
      return { results: [], success: true, meta: { rows_read: 0, rows_written: Number(changes) } };
    },
    first: async (column?: string) => {
      const row = engine.prepare(sql).get(...(values as never[])) ?? null;
      return column === undefined || row === null ? row : (row[column] ?? null);
    },
    raw: async () => {
      const stmt = engine.prepare(sql);
      stmt.setReturnArrays(true);
      return stmt.all(...(values as never[]));
    },
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: { all: () => Promise<unknown> }[]) => {
      const out = [];
      for (const s of statements) out.push(await s.all());
      return out;
    },
  };
}

/**
 * SQLite's own plan for a query builder's SQL (`EXPLAIN QUERY PLAN`), one line per step. Tests use it to prove a query
 * seeks an index instead of scanning a table. Tests only.
 */
export async function queryPlan(db: Db, query: unknown): Promise<string[]> {
  const q = query as {
    toSQL?: () => { sql: string; params: unknown[] };
    getSQL?: () => unknown;
  };
  let sql: string;
  let params: unknown[];
  if (typeof q.toSQL === "function") {
    ({ sql, params } = q.toSQL());
  } else {
    const wrapper = typeof q.getSQL === "function" ? q.getSQL() : query;
    const dialect = (
      db as unknown as {
        dialect: { sqlToQuery(query: unknown): { sql: string; params: unknown[] } };
      }
    ).dialect;
    ({ sql, params } = dialect.sqlToQuery(wrapper));
  }
  const d1 = D1_BINDINGS.get(db);
  if (d1) {
    const { results = [] } = await d1
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all();
    return results.map((row) => {
      const record = row as Record<string, unknown>;
      return String(record.detail ?? Object.values(record).at(-1));
    });
  }
  const engine = engines.get(db);
  if (!engine) throw new Error("queryPlan needs a db from testDb()");
  return engine
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as never[]))
    .map((row) => String(row.detail));
}

/** Rows materialized by reads, including cursor/candidate reads; a proxy for D1 response work. */
export const readCost = (db: Db) => ({ ...(reads.get(db) ?? { rows: 0, queries: 0 }) });

/** Cumulative write cost of everything run through a `testDb()` instance. Tests only. */
export const writeCost = (db: Db): WriteCost => ({
  ...(costs.get(db) ?? { rows: 0, indexEntries: 0 }),
});

/**
 * In-memory SQLite behind Drizzle's proxy driver, with every migration applied; or, when the d1 setup
 * file installed a real local D1 binding, Drizzle's D1 driver over that binding (wrapped in `meterD1`).
 * Tests only.
 */
export function testDb(): Db {
  if (process.env.TALLO_TEST_DB !== "d1") return testDbSqlite();
  const d1 = stateOf();
  if (!d1) throw new Error("TALLO_TEST_DB=d1 needs the d1-db setup file to install a D1 binding");
  const cost: WriteCost = { rows: 0, indexEntries: 0 };
  const read = { rows: 0, queries: 0 };
  const binding = trackedBinding(d1.binding, cost, read);
  const db = drizzleD1(meterD1(binding) as never, { schema }) as unknown as Db;
  costs.set(db, cost);
  reads.set(db, read);
  D1_BINDINGS.set(db, d1.binding);
  return db;
}

function testDbSqlite(): Db {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(new URL(file, MIGRATIONS), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) sqlite.exec(statement);
    }
  }
  const cost: WriteCost = { rows: 0, indexEntries: 0 };
  const read = { rows: 0, queries: 0 };
  const totalChanges = () => Number(sqlite.prepare("SELECT total_changes() AS n").get()?.n);
  const indexRoots = () =>
    new Set(
      sqlite
        .prepare("SELECT rootpage FROM sqlite_schema WHERE type = 'index' AND rootpage > 0")
        .all()
        .map((r) => Number(r.rootpage)),
    );
  const run = (sql: string, params: unknown[], method: string) => {
    const stmt = sqlite.prepare(sql);
    if (method === "run") {
      const before = totalChanges();
      const roots = indexRoots();
      const opened = sqlite
        .prepare(`EXPLAIN ${sql}`)
        .all(...(params as never[]))
        .filter((op) => op.opcode === "OpenWrite" && roots.has(Number(op.p2))).length;
      const { changes } = stmt.run(...(params as never[]));
      cost.rows += totalChanges() - before;
      cost.indexEntries += Number(changes) * opened;
      return { rows: [], meta: { changes: Number(changes) } };
    }
    stmt.setReturnArrays(true);
    const rows = stmt.all(...(params as never[])) as unknown as unknown[][];
    read.rows += rows.length;
    read.queries++;
    return { rows: method === "get" ? (rows[0] ?? []) : rows };
  };
  const db = drizzleProxy(
    async (sql, params, method) => run(sql, params, method),
    async (queries) => {
      sqlite.exec("BEGIN");
      try {
        const out = queries.map((q) => run(q.sql, q.params, q.method));
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    { schema },
  ) as unknown as Db;
  costs.set(db, cost);
  reads.set(db, read);
  engines.set(db, sqlite);
  return db;
}

// Read helpers the tests use to look at what ingest wrote. No route uses them.

/** Inspect visible ingested rows for tests; not a second public search implementation. */
export async function inspectJobs(
  db: Db,
  input: { q?: string; includeStale?: boolean; limit: number },
  now = Math.floor(Date.now() / 1000),
) {
  const match = input.q ? ftsQuery(input.q) : undefined;
  if (input.q && !match) return { jobs: [], nextCursor: null };
  const where: (SQL | undefined)[] = [
    ...visibleJobs(now, input),
    match
      ? sql`${jobs.id} IN (SELECT rowid FROM jobs_fts WHERE jobs_fts MATCH ${match})`
      : undefined,
  ];
  const rows = await db
    .select(summary)
    .from(jobs)
    .where(and(...where))
    .orderBy(desc(jobs.sortAt), desc(jobs.id))
    .limit(input.limit);
  const page = rows.slice(0, input.limit).map(({ facts, ...row }) => ({
    ...row,
    pay: payOf(facts),
  }));
  return { jobs: page };
}

export async function getJob(db: Db, id: number) {
  const row = (await db.select().from(jobs).where(eq(jobs.id, id)).limit(1))[0];
  return row ? { ...row, pay: payOf(row.facts) } : undefined;
}
