import { slug } from "@tallo/catalog";
import { LOCAL_EGRESS, leaseUntil, SCHEDULE, type SourceConfig, tierFor } from "@tallo/contracts";
import { and, eq, gt, sql } from "drizzle-orm";
import { batch, type Db, jsonIds } from "./db.ts";
import { sources } from "./schema.ts";

/** Statements per D1 batch when registering boards (one statement per board). */
const REGISTER_BATCH = 100;

/**
 * Boards the AWS canary may claim: everything except those that need the Mac's egress
 * (`params.egress: "local"`). The Mac runner does not claim; it collects every board.
 */
const cloudEligible = sql`json_extract(${sources.params}, '$.egress') IS NOT ${LOCAL_EGRESS}`;

export interface ClaimedSource {
  id: string;
  platform: string;
  key: string;
  company: string;
  params: Record<string, string | number | boolean>;
  /** The listing validator the last complete run stored: the claimer's listing may answer 304 to it. */
  listingValidator: string | null;
}

/**
 * Claim up to `limit` due boards on `platforms`. One statement: the subquery picks the most overdue
 * boards and the outer `WHERE` re-checks the due time, so two claimers never get the same board.
 * A claimed board is leased (its `next_due_at` moves to now + lease) until its run finalizes.
 */
export async function claimDue(
  db: Db,
  now: number,
  limit: number,
  platforms: readonly string[],
): Promise<ClaimedSource[]> {
  if (limit < 1 || platforms.length === 0) return [];
  const due = sql`next_due_at <= ${now} AND status = 'active' AND ${cloudEligible} AND platform IN (SELECT value FROM json_each(${JSON.stringify(platforms)}))`;
  return db
    .update(sources)
    .set({ nextDueAt: leaseUntil(now) })
    .where(
      sql`id IN (SELECT id FROM sources WHERE ${due} ORDER BY next_due_at LIMIT ${limit}) AND ${due}`,
    )
    .returning({
      id: sources.id,
      platform: sources.platform,
      key: sources.key,
      company: sources.company,
      params: sources.params,
      listingValidator: sources.listingValidator,
    });
}

/**
 * Hourly repair. A board that is not dead is never scheduled further out than the longest policy
 * interval, so a due time beyond it can only be a bad write, and the board would not be collected for
 * months. Such boards are made due now. (A claim's lease ends within thirty minutes, so no other stuck
 * state needs a repair.)
 */
export async function repairSchedule(db: Db, now = Math.floor(Date.now() / 1000)): Promise<number> {
  const rows = await db
    .update(sources)
    .set({ nextDueAt: now })
    .where(and(eq(sources.status, "active"), gt(sources.nextDueAt, now + SCHEDULE.deadInterval)))
    .returning({ id: sources.id });
  return rows.length;
}

/**
 * Upsert the reviewed board configs (from `sources/*.json`) and the hot list. A new board is due
 * now. An existing board keeps its schedule, so re-registering never makes every board due at once.
 * Only the tier changes: a board that becomes hot is due now, so the next pass collects it.
 */
export async function registerSources(
  db: Db,
  configs: SourceConfig[],
  hot: ReadonlySet<string>,
): Promise<{ registered: number; skippedRetiring: string[] }> {
  const retiring =
    configs.length === 0
      ? []
      : await db
          .select({ id: sources.id })
          .from(sources)
          .where(
            and(
              sql`${sources.id} IN ${jsonIds(configs.map((source) => source.id))}`,
              eq(sources.status, "retiring"),
            ),
          );
  const skippedRetiring = retiring.map((s) => s.id).sort();
  const skip = new Set(skippedRetiring);
  const kept = configs.filter((source) => !skip.has(source.id));
  const keptHot = new Set([...hot].filter((id) => !skip.has(id)));
  const statements = kept.map((source) => {
    const tier = tierFor(keptHot.has(source.id));
    const fields = {
      platform: source.platform,
      key: source.key,
      company: source.company,
      companySlug: slug(source.company),
      params: source.params,
    };
    return db
      .insert(sources)
      .values({ id: source.id, ...fields, tier, nextDueAt: 0 })
      .onConflictDoUpdate({
        target: sources.id,
        set: {
          ...fields,
          tier,
          nextDueAt: sql`CASE WHEN ${tier} = 'hot' AND ${sources.tier} != 'hot' THEN 0 ELSE ${sources.nextDueAt} END`,
        },
      });
  });
  for (let i = 0; i < statements.length; i += REGISTER_BATCH) {
    const part = statements.slice(i, i + REGISTER_BATCH);
    if (part.length) await batch(db, part);
  }
  return { registered: kept.length, skippedRetiring };
}
