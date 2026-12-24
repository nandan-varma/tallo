import type { SiteStats } from "@tallo/contracts";

/** The public status snapshot, reduced to what the liveness check needs (see `pages/status.json.ts`). */
export interface StatusSummary {
  asOf: number;
  boards: number;
  health: {
    failing: number;
    partial: number;
    dead: number;
  };
  freshness: {
    listed1d: number | null;
    listed7d: number;
    newestRunAt: number | null;
  };
}

export function statusSummary(stats: SiteStats): StatusSummary {
  return {
    asOf: stats.asOf,
    boards: stats.boards,
    health: {
      failing: stats.health.failing,
      partial: stats.health.partial,
      dead: stats.health.dead,
    },
    freshness: {
      listed1d: stats.freshness.listed1d ?? null,
      listed7d: stats.freshness.listed7d,
      newestRunAt: stats.freshness.newestRunAt,
    },
  };
}
