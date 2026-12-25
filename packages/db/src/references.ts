import { type SQL, sql } from "drizzle-orm";
import { chunks, type Db } from "./db.ts";
import { jobs } from "./schema.ts";

/** Hashes per lookup; each list travels as one JSON param. */
const HASH_CHUNK = 500;

/**
 * A query for the `hash` of each of `hashes` that some job row references (a row that also matches `where`, when
 * given). Each hash is one EXISTS probe on `jobs_jd_hash_idx`, which stops at the first referencing row: a description
 * shared by hundreds of postings costs one row read, not hundreds.
 */
export const referencedQuery = (hashes: readonly string[], where?: SQL): SQL =>
  sql`SELECT h.value AS hash FROM json_each(${JSON.stringify(hashes)}) AS h WHERE EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.jdHash} = h.value${where ? sql` AND ${where}` : sql``})`;

/** Which of `hashes` some job row references (see `referencedQuery`). */
export async function referencedHashes(
  db: Db,
  hashes: readonly string[],
  where?: SQL,
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const part of chunks([...new Set(hashes)], HASH_CHUNK)) {
    const rows = await db
      .select({ hash: sql<string>`hash` })
      .from(sql`(${referencedQuery(part, where)})`);
    for (const row of rows) found.add(row.hash);
  }
  return found;
}
