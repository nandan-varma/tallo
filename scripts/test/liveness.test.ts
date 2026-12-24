import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluate,
  LISTED_1D_FLOOR,
  MAX_AGE_SECONDS,
  RUN_MAX_AGE_SECONDS,
  run,
  type StatusSummary,
} from "../liveness.ts";

const NOW = 1_800_000_000;

function snapshot(
  overrides: Partial<StatusSummary> = {},
  freshness: Partial<StatusSummary["freshness"]> = {},
): StatusSummary {
  return {
    asOf: NOW - 600,
    boards: 11_600,
    ...overrides,
    freshness: {
      listed1d: 10_045,
      listed7d: 10_600,
      newestRunAt: NOW - 1_800,
      ...freshness,
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("liveness status check", () => {
  it("passes a healthy snapshot (about 87% listed in a day)", () => {
    const verdict = evaluate(snapshot(), NOW);
    expect(verdict.ok).toBe(true);
    expect(verdict.failures).toEqual([]);
    expect(verdict.share).toBeCloseTo(10_045 / 11_600);
    expect(verdict.share!).toBeGreaterThan(LISTED_1D_FLOOR);
  });

  it("passes exactly at the floor and fails below it", () => {
    expect(evaluate(snapshot({ boards: 100 }, { listed1d: 70 }), NOW).ok).toBe(true);
    const below = evaluate(snapshot({ boards: 100 }, { listed1d: 69 }), NOW);
    expect(below.ok).toBe(false);
    expect(below.failures.some((f) => f.includes("below 70%"))).toBe(true);
  });

  it("fails on a snapshot over six hours old or no collection run in a day", () => {
    const staleSnapshot = evaluate(snapshot({ asOf: NOW - MAX_AGE_SECONDS - 1 }), NOW);
    expect(staleSnapshot.ok).toBe(false);
    expect(staleSnapshot.failures.some((f) => f.includes("snapshot is"))).toBe(true);

    const sleepingMac = evaluate(snapshot({}, { newestRunAt: NOW - MAX_AGE_SECONDS - 1 }), NOW);
    expect(sleepingMac.ok).toBe(true);

    const staleRun = evaluate(snapshot({}, { newestRunAt: NOW - RUN_MAX_AGE_SECONDS - 1 }), NOW);
    expect(staleRun.ok).toBe(false);
    expect(staleRun.failures.some((f) => f.includes("last collection run is"))).toBe(true);
  });

  it("fails when the fresh-board metric is missing, null or malformed", () => {
    for (const listed1d of [undefined, null, -1, 11_601, 1.5]) {
      const verdict = evaluate(
        snapshot({}, { listed1d: listed1d as unknown as number | null }),
        NOW,
      );
      expect(verdict.ok, String(listed1d)).toBe(false);
      expect(verdict.failures.some((f) => f.includes("last 24h"))).toBe(true);
    }
    expect(evaluate(snapshot({ boards: 0 }), NOW).ok).toBe(false);
    expect(evaluate(null, NOW).ok).toBe(false);
  });

  it("fetches the public summary and exits green on healthy data", async () => {
    const fetchMock = vi.fn(async () => Response.json(snapshot()));
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const verdict = await run("https://example.test/status.json", NOW);
    expect(verdict.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.test/status.json",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    log.mockRestore();
  });

  it("throws on a non-200 status response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    await expect(run("https://example.test/status.json", NOW)).rejects.toThrow("503");
  });
});
