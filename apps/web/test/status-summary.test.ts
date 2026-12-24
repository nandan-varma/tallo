import type { SiteStats } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { statusSummary } from "@/lib/status-summary";

describe("statusSummary", () => {
  it("keeps the headline fields and maps a missing one-day count to null", () => {
    const stats = {
      asOf: 100,
      boards: 50,
      health: { failing: 4, partial: 2, dead: 1 },
      freshness: {
        listed7d: 45,
        newestRunAt: 90,
      },
    } as unknown as SiteStats;
    expect(statusSummary(stats)).toEqual({
      asOf: 100,
      boards: 50,
      health: { failing: 4, partial: 2, dead: 1 },
      freshness: { listed1d: null, listed7d: 45, newestRunAt: 90 },
    });
  });
});
