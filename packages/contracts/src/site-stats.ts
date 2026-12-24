import { z } from "zod";

/**
 * The numbers behind the /status page. One snapshot, computed by the API's scheduled cron (every 4 hours, the catalog
 * part once a week) and stored as a single row, so a page view never reads the catalog: the web Worker fetches that one
 * row and keeps it at the edge for an hour, and the rendered page for longer. Figures are exact counts of what the
 * catalog holds, as of `asOf` / `catalogAsOf`.
 */
export const SITE_STATS_TTL_SECONDS = 3600;
export const SITE_STATS_CACHE_CONTROL = `public, max-age=${SITE_STATS_TTL_SECONDS}, s-maxage=${SITE_STATS_TTL_SECONDS}, stale-while-revalidate=86400`;

/** How many daily points of history a snapshot carries. */
export const SITE_STATS_HISTORY_DAYS = 60;

const count = z.number().int().nonnegative();
const share = z.number().min(0).max(1);

export const siteStatsSchema = z.object({
  asOf: count,
  catalogAsOf: count,
  openJobs: count,
  collectedTotal: count,
  employers: count,
  boards: count,
  platforms: count,
  freshness: z.object({
    /** Added after the first snapshots; absent only until the next hourly refresh. */
    listed1d: count.optional(),
    listed7d: count,
    listed14d: count,
    newestRunAt: count.nullable(),
    added24h: count,
    added7d: count,
    closed7d: count,
  }),
  health: z.object({
    failing: count,
    partial: count.default(0),
    dead: count,
    /** Per-platform health, added after the first snapshots: defaults to empty until the next hourly refresh. */
    byPlatform: z
      .record(
        z.string(),
        z.object({
          boards: count,
          listed1d: count,
          listed7d: count,
          failing: count,
          partial: count.default(0),
        }),
      )
      .default({}),
  }),
  byPlatform: z.array(z.object({ platform: z.string(), boards: count, open: count })),
  topEmployers: z.array(z.object({ name: z.string(), open: count })),
  countries: z.object({ distinct: count, top: z.array(z.object({ code: z.string(), share })) }),
  mix: z.object({
    remote: share,
    hybrid: share,
    onsite: share,
    unstated: share,
    payStated: share,
    postedStated: share,
    countryStated: share,
  }),
  history: z.array(z.object({ day: count, openJobs: count, added: count })),
});
export type SiteStats = z.infer<typeof siteStatsSchema>;
