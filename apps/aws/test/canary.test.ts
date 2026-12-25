import { IngestHttpError, type Outcome } from "@tallo/collect";
import { describe, expect, it } from "vitest";
import { type CanaryDeps, type ClaimedBoard, runCanary } from "../src/canary.ts";

const board = (key: string): ClaimedBoard => ({
  source: { id: `greenhouse:${key}`, platform: "greenhouse", key, company: key, params: {} },
  validator: null,
});
const outcome = (over: Partial<Outcome> = {}): Outcome => ({
  seenIds: [],
  listingComplete: true,
  detailsComplete: true,
  emptyIsAuthoritative: false,
  requests: 2,
  finishedAt: 1,
  issues: [],
  boardNotFound: false,
  notModified: false,
  changed: 0,
  ...over,
});
const log = { info() {}, warn() {}, error() {} };

function deps(over: Partial<CanaryDeps> = {}) {
  const collected: { id: string; maxRunMs: number }[] = [];
  const claims: number[] = [];
  const d: CanaryDeps = {
    claim: async (limit) => {
      claims.push(limit);
      return ["a", "b", "c"].map(board);
    },
    collect: async ({ source }, maxRunMs) => {
      collected.push({ id: source.id, maxRunMs });
      return outcome();
    },
    remainingMs: () => 600_000,
    log,
    ...over,
  };
  return { d, collected, claims };
}

describe("runCanary", () => {
  it("claims up to the limit and collects every claimed board within the Lambda's remaining time", async () => {
    const { d, collected, claims } = deps();
    expect(await runCanary(d, 20)).toEqual({
      claimed: 3,
      complete: 3,
      partial: 0,
      busy: 0,
      skipped: 0,
      failed: 0,
      requests: 6,
    });
    expect(claims).toEqual([20]);
    expect(collected.map((c) => c.id).sort()).toEqual([
      "greenhouse:a",
      "greenhouse:b",
      "greenhouse:c",
    ]);
    // Thirty seconds are held back so each run can finalize before the timeout.
    expect(collected.every((c) => c.maxRunMs === 570_000)).toBe(true);
  });

  it("counts partial runs and busy boards without failing", async () => {
    const { d } = deps({
      collect: async ({ source }) => {
        if (source.key === "a") throw new IngestHttpError(409, "already running");
        return outcome({ listingComplete: source.key !== "b" });
      },
    });
    expect(await runCanary(d, 20)).toMatchObject({ complete: 1, partial: 1, busy: 1, failed: 0 });
  });

  it("skips boards once too little time is left", async () => {
    let left = 200_000;
    const { d, collected } = deps({
      remainingMs: () => left,
      collect: async ({ source }) => {
        left -= 60_000;
        collected.push({ id: source.id, maxRunMs: 0 });
        return outcome();
      },
    });
    const summary = await runCanary(d, 20);
    expect(summary.skipped + summary.complete).toBe(3);
    expect(summary.skipped).toBeGreaterThan(0);
  });

  it("finishes the pass, then throws when a board failed so the alarm fires", async () => {
    const { d, collected } = deps({
      collect: async ({ source }, maxRunMs) => {
        collected.push({ id: source.id, maxRunMs });
        if (source.key === "b") throw new Error("API unreachable");
        return outcome();
      },
    });
    await expect(runCanary(d, 20)).rejects.toThrow("1 of 3 canary boards failed");
    expect(collected).toHaveLength(3);
  });

  it("a failed claim fails the invocation", async () => {
    const { d } = deps({
      claim: async () => {
        throw new Error("Claim answered 503");
      },
    });
    await expect(runCanary(d, 20)).rejects.toThrow("Claim answered 503");
  });

  it("an empty claim is a quiet success", async () => {
    const { d } = deps({ claim: async () => [] });
    expect(await runCanary(d, 20)).toMatchObject({ claimed: 0, failed: 0 });
  });
});
