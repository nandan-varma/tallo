import { readFileSync } from "node:fs";
import {
  type Finalize,
  type FinalizeResult,
  finalizeSchema,
  type Issue,
  type JobFacts,
  type SourceConfig,
} from "@tallo/contracts";
import { createHostLimiter, HttpError } from "@tallo/http";
import { microsoft } from "@tallo/platforms";
import { describe, expect, it, vi } from "vitest";
import {
  advance,
  BOARD_BUDGET_MS,
  begin,
  collectSource,
  complete,
  type EngineOptions,
  emptyProgress,
  type Ingest,
  inThreadCpu,
  loadPlan,
  memoryScratch,
  type Plan,
  type Progress,
  savePlan,
} from "../src/index.ts";

const fx = (name: string) =>
  readFileSync(new URL(`../../platforms/test/fixtures/${name}.json`, import.meta.url), "utf8");
const source: SourceConfig = {
  id: "greenhouse:stripe",
  platform: "greenhouse",
  key: "stripe",
  company: "Stripe",
  params: {},
};
const log = { info() {}, warn() {}, error() {} };

/** Fake Greenhouse: list from the fixture, details from the pay-transparency fixture. */
const fetchFake: typeof fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.endsWith("/jobs")) return new Response(fx("greenhouse-list"));
  return new Response(fx("greenhouse-detail"));
};

function fakeIngest(over: Partial<Ingest> = {}) {
  const calls = {
    finalize: [] as Finalize[],
    applied: [] as JobFacts[],
  };
  const blobs = new Set<string>();
  const ingest: Ingest = {
    startRun: async () => ({ validator: null }),
    async diffOrFinish(runId, postings, finish) {
      const changed = await this.diff(runId, postings);
      return changed.length
        ? { changed }
        : {
            changed,
            finalized: await this.finalize(runId, {
              ...finish,
              seenIds: postings.map((p) => p.id),
            }),
          };
    },
    async syncRun(runId, input) {
      if (input.postings) {
        const changed = await this.diff(runId, input.postings);
        if (changed.length) return { changed };
        return {
          changed,
          finalized: await this.finalize(runId, {
            ...input.finish,
            seenIds: input.postings.map((p) => p.id),
          }),
        };
      }
      return {
        changed: [],
        finalized: await this.finalize(runId, { ...input.finish, seenIds: [] }),
      };
    },
    diff: async (_runId, postings) => postings.map((p) => p.id),
    missingBlobs: async (hashes) => hashes.filter((h) => !blobs.has(h)),
    putJd: async (hash) => void blobs.add(hash),
    applyJobs: async (_runId, jobs) => {
      calls.applied.push(...jobs);
      return { applied: jobs.length, ...{ invalid: [], bounded: [] }, missingBlobs: [] };
    },
    finalize: async (_runId, body) => {
      calls.finalize.push(body);
      return {
        status: body.listingComplete ? "complete" : "partial",
        closureApplied: false,
        closed: 0,
        reopened: 0,
        applied: true,
      };
    },
    ...over,
  };
  return { ingest, calls };
}

const meta = { runId: "run-engine-0001", runnerId: "test", version: "t" };
const options = (ingest: Ingest, scratch = memoryScratch()): EngineOptions => ({
  ingest,
  scratch,
  log,
  fetch: fetchFake,
  retryDelay: () => 0,
  detailConcurrency: 1,
});

describe("collectSource", () => {
  it("lists, maps and closes a complete run in one pass", async () => {
    const { ingest, calls } = fakeIngest();
    const result = await collectSource(source, meta, options(ingest));
    expect(result).toMatchObject({ listingComplete: true, detailsComplete: true, changed: 2 });
    expect(calls.finalize).toHaveLength(1);
    expect(calls.applied).toHaveLength(2);
  });

  it("drops a posting the source no longer has instead of failing the board", async () => {
    const { ingest, calls } = fakeIngest();
    const walmart: SourceConfig = {
      id: "walmart:walmart",
      platform: "walmart",
      key: "walmart",
      company: "Walmart",
      params: {},
    };
    const sitemap = `<urlset><url><loc>https://careers.walmart.com/us/en/jobs/R-1</loc></url>
<url><loc>https://careers.walmart.com/us/en/jobs/R-2</loc></url></urlset>`;
    const detail = `<script id=__NEXT_DATA__ type="application/json">${JSON.stringify({ props: { pageProps: JSON.parse(fx("walmart-detail")) } })}</script>`;
    const notFound = `<html><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"path":"/us/en/job-not-found"}}}</script></html>`;
    const walmartFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("sitemap.xml")) return new Response(sitemap);
      if (url.pathname.endsWith("R-1")) return new Response(detail);
      return new Response(notFound);
    };
    const result = await collectSource(walmart, meta, { ...options(ingest), fetch: walmartFetch });
    // R-2 is gone: it is not "seen", so the normal absence rule may close it; the run still completes.
    expect(result).toMatchObject({ listingComplete: true, detailsComplete: true });
    expect(calls.finalize[0]!.seenIds).toEqual(["R-1"]);
    expect(calls.finalize[0]!.issues?.some((i) => i.code === "gone")).toBe(true);
  });
});

describe("host refusal during details", () => {
  it("stops the remaining details on the breaker and closes a partial run without closing jobs", async () => {
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => ({
      ...template,
      id: String(1000 + i),
    }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
      return new Response("forbidden", { status: 403 });
    };
    const { ingest, calls } = fakeIngest();
    const run = await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      detailConcurrency: 1,
      limiter: createHostLimiter(),
    });
    expect(calls.finalize).toHaveLength(1);
    expect(run).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      seenIds: [],
      changed: 0,
    });
    expect(calls.applied).toHaveLength(0);
    // Only the listing and the eight refusals that tripped the breaker were requested; the rest were skipped.
    expect(run.requests).toBe(9);
    expect(calls.finalize[0]?.issues?.some((i) => i.code === "detail")).toBe(true);
  });
});

describe("host refusal on the last changed posting", () => {
  it("closes partial (never complete) and keeps the applied postings", async () => {
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result = Array.from({ length: 10 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    let details = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
      details++;
      if (details <= 2) return new Response(fx("bamboohr-detail"));
      return new Response("forbidden", { status: 403 });
    };
    const { ingest, calls } = fakeIngest();
    const run = await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      detailConcurrency: 1,
      limiter: createHostLimiter(),
    });
    // The 2 postings before the refusal were applied; the eighth 403 tripped the breaker on the last posting.
    expect(calls.applied).toHaveLength(2);
    expect(calls.finalize).toHaveLength(1);
    expect(run).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      seenIds: [],
      changed: 0,
    });
    expect(calls.finalize[0]?.issues?.some((i) => i.code === "detail")).toBe(true);
  });
});

describe("board wall-time budget", () => {
  it("stops starting details at the budget, keeps applied postings, and the next run finishes", async () => {
    expect(BOARD_BUDGET_MS).toBe(90 * 60_000);
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result = Array.from({ length: 8 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    let now = 1_800_000_000;
    let step = 20;
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
      now += step;
      return new Response(fx("bamboohr-detail"));
    };
    const { ingest, calls } = fakeIngest();
    const appliedIds = new Set<string>();
    const stateful = {
      ...ingest,
      diff: async (_runId: string, postings: { id: string; hash: string }[]) =>
        postings.map((p) => p.id).filter((id) => !appliedIds.has(id)),
      applyJobs: async (runId: string, jobs: JobFacts[], uploaded?: string[]) => {
        for (const job of jobs) appliedIds.add(job.postingId);
        return ingest.applyJobs(runId, jobs, uploaded);
      },
    };
    const first = await collectSource(board, meta, {
      ...options(stateful),
      fetch: fetchImpl,
      detailConcurrency: 1,
      now: () => now,
      boardBudgetMs: 60_000,
    });
    expect(first).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      seenIds: [],
      changed: 0,
      stoppedByBudget: true,
      progressed: true,
    });
    expect(calls.applied).toHaveLength(3);
    expect(calls.finalize[0]?.issues).toEqual([]);
    expect(calls.finalize[0]?.progressed).toBe(true);

    now += 1_000;
    step = 1;
    const second = await collectSource(
      board,
      { ...meta, runId: "run-engine-0002" },
      {
        ...options(stateful),
        fetch: fetchImpl,
        detailConcurrency: 1,
        now: () => now,
        boardBudgetMs: 10 * 60_000,
      },
    );
    expect(second).toMatchObject({ listingComplete: true, detailsComplete: true });
    expect(calls.applied).toHaveLength(8);
    expect(calls.finalize[1]?.seenIds).toEqual(result.map((r) => String(r.id)));
  });

  it("does not mark a budget stop without any applied posting as progress", async () => {
    let now = 1_800_000_000;
    const { ingest, calls } = fakeIngest({
      diff: async (_runId, postings) => {
        now += 100;
        return postings.map((p) => p.id);
      },
    });
    const result = await collectSource(source, meta, {
      ...options(ingest),
      now: () => now,
      boardBudgetMs: 50_000,
    });
    expect(result).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      changed: 0,
    });
    expect(result.stoppedByBudget).toBeUndefined();
    expect(result.progressed).toBeUndefined();
    expect(calls.applied).toHaveLength(0);
    expect(calls.finalize[0]?.progressed).toBeUndefined();
  });

  it.each([
    ["PostingGone", () => new Response("", { status: 404 })],
    [
      "timeout",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "does not count a budget stop as progress when details started and all failed (%s)",
    async (_name, detail) => {
      let now = 1_800_000_000;
      let details = 0;
      const board: SourceConfig = {
        id: "bamboohr:big",
        platform: "bamboohr",
        key: "big",
        company: "Big",
        params: {},
      };
      const template = JSON.parse(fx("bamboohr-list")).result[0];
      const result = Array.from({ length: 8 }, (_, i) => ({ ...template, id: String(1000 + i) }));
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/careers/list"))
          return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
        details++;
        now += 20;
        return detail();
      };
      const { ingest, calls } = fakeIngest();
      const outcome = await collectSource(board, meta, {
        ...options(ingest),
        fetch: fetchImpl,
        detailConcurrency: 1,
        now: () => now,
        boardBudgetMs: 30_000,
      });
      expect(details).toBeGreaterThan(0);
      expect(calls.applied).toHaveLength(0);
      expect(outcome).toMatchObject({
        listingComplete: false,
        detailsComplete: false,
        seenIds: [],
      });
      expect(outcome.progressed).toBeUndefined();
      expect(outcome.stoppedByBudget).toBeUndefined();
      expect(calls.finalize[0]?.progressed).toBeUndefined();
    },
  );

  it("stops listing at the board budget, closes partial and records a pagination issue", async () => {
    let now = 1_800_000_000;
    let details = 0;
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result = Array.from({ length: 8 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list")) {
        now += 100;
        return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
      }
      details++;
      return new Response(fx("bamboohr-detail"));
    };
    const { ingest, calls } = fakeIngest();
    const outcome = await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      now: () => now,
      boardBudgetMs: 50_000,
    });
    expect(details).toBe(0);
    expect(outcome).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      seenIds: [],
      changed: 0,
    });
    expect(outcome.stoppedByBudget).toBeUndefined();
    expect(calls.applied).toHaveLength(0);
    expect(calls.finalize[0]).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
    });
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({
        code: "pagination",
        message: expect.stringMatching(/board time budget/),
      }),
    );
  });

  it("never reports a completed run when the server says the run was already reaped", async () => {
    const { ingest, calls } = fakeIngest({
      finalize: async (_runId, body) => {
        calls.finalize.push(body);
        return { status: "partial", closureApplied: false, closed: 0, reopened: 0, applied: false };
      },
    });
    const outcome = await collectSource(source, meta, options(ingest));
    expect(outcome).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      notApplied: true,
    });
    expect(outcome.issues).toContainEqual(
      expect.objectContaining({
        code: "http",
        retryable: true,
        message: expect.stringMatching(/no longer running/),
      }),
    );
  });

  it("treats an older API response without applied as applied", async () => {
    let now = 1_800_000_000;
    const step = 20;
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result = Array.from({ length: 8 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
      now += step;
      return new Response(fx("bamboohr-detail"));
    };
    const oldResult: FinalizeResult = {
      status: "partial",
      closureApplied: false,
      closed: 0,
      reopened: 0,
    };
    const { ingest, calls } = fakeIngest();
    ingest.finalize = async (_runId, body) => {
      calls.finalize.push(body);
      return oldResult;
    };
    const outcome = await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      detailConcurrency: 1,
      now: () => now,
      boardBudgetMs: 60_000,
    });
    expect(outcome).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      stoppedByBudget: true,
      progressed: true,
    });
    expect(outcome.notApplied).toBeUndefined();
    expect(outcome.issues.some((i) => /no longer running/.test(i.message))).toBe(false);
    expect(calls.finalize).toHaveLength(1);
  });

  it("does not continue a budget stop when the server rejects progressed", async () => {
    let now = 1_800_000_000;
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result = Array.from({ length: 8 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: result.length }, result }));
      now += 20;
      return new Response(fx("bamboohr-detail"));
    };
    const rejected: FinalizeResult = {
      status: "partial",
      closureApplied: false,
      closed: 0,
      reopened: 0,
      applied: true,
      progressed: false,
    };
    const { ingest, calls } = fakeIngest();
    ingest.finalize = async (_runId, body) => {
      calls.finalize.push(body);
      return rejected;
    };
    const outcome = await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      detailConcurrency: 1,
      now: () => now,
      boardBudgetMs: 60_000,
    });
    expect(calls.finalize[0]?.progressed).toBe(true);
    expect(outcome).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      progressed: false,
    });
    expect(outcome.stoppedByBudget).toBeUndefined();
  });

  it("never reports an unchanged board as complete when diffOrFinish was a no-op", async () => {
    const { ingest, calls } = fakeIngest({
      diff: async () => [],
      finalize: async (_runId, body) => {
        calls.finalize.push(body);
        return { status: "partial", closureApplied: false, closed: 0, reopened: 0, applied: false };
      },
    });
    const outcome = await collectSource(source, meta, options(ingest));
    expect(outcome).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      notApplied: true,
    });
    expect(outcome.issues).toContainEqual(
      expect.objectContaining({
        code: "http",
        retryable: true,
        message: expect.stringMatching(/no longer running/),
      }),
    );
    expect(calls.finalize).toHaveLength(1);
  });
});

describe("timings", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // BambooHR: a thin list and one detail request per posting, so the limiter and detail phases both have work.
  const bamboo: SourceConfig = {
    id: "bamboohr:small",
    platform: "bamboohr",
    key: "small",
    company: "Small",
    params: {},
  };
  const template = JSON.parse(fx("bamboohr-list")).result[0];
  const result = [1, 2, 3].map((i) => ({ ...template, id: String(1000 + i) }));
  const slowFetch: typeof fetch = async (input) => {
    await sleep(20);
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.pathname.endsWith("/careers/list")
      ? new Response(JSON.stringify({ meta: { totalCount: 3 }, result }))
      : new Response(fx("bamboohr-detail"));
  };

  it("splits a sequential board's wall time into phases that add up", async () => {
    const { ingest } = fakeIngest({
      diff: async (_r, postings) => {
        await sleep(25);
        return postings.map((p) => p.id);
      },
      applyJobs: async (_r, jobs) => {
        await sleep(15);
        return { applied: jobs.length, ...{ invalid: [], bounded: [] }, missingBlobs: [] };
      },
      finalize: async () => {
        await sleep(10);
        return { status: "complete", closureApplied: false, closed: 0, reopened: 0, applied: true };
      },
    });
    const started = Date.now();
    const done = await collectSource(bamboo, meta, { ...options(ingest), fetch: slowFetch });
    const wall = Date.now() - started;
    const t = done.timings!;
    expect(t.sourceRequests).toBe(4);
    expect(t.listMs).toBeGreaterThanOrEqual(18);
    expect(t.detailMs).toBeGreaterThanOrEqual(58);
    expect(t.diffMs).toBeGreaterThanOrEqual(24);
    expect(t.finalizeMs).toBeGreaterThanOrEqual(9);
    expect(t.uploadMs).toBeGreaterThanOrEqual(14);
    // start, diff, jobs, finalize: no blob check (204 applies first and only checks missing descriptions).
    expect(t.ingestCalls).toBeGreaterThanOrEqual(4);
    expect(t.bytesIn).toBeGreaterThan(0);
    const parts = t.listMs + t.diffMs + t.detailMs + t.cpuMs + t.uploadMs + t.finalizeMs;
    expect(parts).toBeLessThanOrEqual(wall + 5);
    expect(parts).toBeGreaterThanOrEqual(wall * 0.8);
    expect(t.wallMs).toBeGreaterThanOrEqual(parts - 5);
  });

  it("counts time spent waiting in the host limiter", async () => {
    const { ingest } = fakeIngest();
    const limiter = createHostLimiter({ perHostConcurrency: 1, minHostIntervalMs: 30 });
    const done = await collectSource(bamboo, meta, {
      ...options(ingest),
      fetch: slowFetch,
      limiter,
    });
    // Four requests, each start 30 ms after the last: the waiting is the gap beyond the previous request.
    expect(done.timings!.limiterWaitMs).toBeGreaterThanOrEqual(1);
    expect(done.timings!.limiterWaitMs).toBeLessThanOrEqual(done.timings!.wallMs);
  });

  it("is absent when the sliced path runs without a meter", async () => {
    const { ingest } = fakeIngest();
    const begun = await begin(options(ingest), { ...meta, source, startedAt: 0 });
    if ("finished" in begun) throw new Error("listing failed");
    const progress = await advance(options(ingest), begun.plan, begun.progress);
    const done = await complete(options(ingest), begun.plan, progress, { planStored: false });
    expect(done.timings).toBeUndefined();
  });
});

describe("onPrepared evidence", () => {
  it("serializes raw postings only when onPrepared is set", async () => {
    const { ingest } = fakeIngest();
    const rawPostings = (calls: unknown[][]) =>
      calls.filter(
        ([value]) =>
          typeof value === "object" && value !== null && "id" in value && "listing" in value,
      );
    const spy = vi.spyOn(JSON, "stringify");
    try {
      await collectSource(source, meta, options(ingest));
      expect(rawPostings(spy.mock.calls)).toHaveLength(0);

      spy.mockClear();
      const entries: { postingId: string; raw: string }[] = [];
      await collectSource(source, meta, {
        ...options(ingest),
        onPrepared: (_src, entry) => void entries.push(entry),
      });
      expect(rawPostings(spy.mock.calls)).toHaveLength(2);
      expect(entries).toHaveLength(2);
      for (const entry of entries) {
        const parsed = JSON.parse(entry.raw) as { id: string; listing: unknown };
        expect(parsed).toEqual(
          expect.objectContaining({ id: entry.postingId, listing: expect.any(Object) }),
        );
        expect(entry.raw).toBe(JSON.stringify(JSON.parse(entry.raw)));
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("bounded fields and rejected postings", () => {
  it("reports a bounded field as a schema issue and still applies and completes the run", async () => {
    const { ingest, calls } = fakeIngest();
    const cpu = {
      ...inThreadCpu,
      prepare: async (...args: Parameters<typeof inThreadCpu.prepare>) => ({
        ...(await inThreadCpu.prepare(...args)),
        notes: ["url is 3000 characters (max 2048); stored as null"],
      }),
    };
    const result = await collectSource(source, meta, { ...options(ingest), cpu });
    expect(result).toMatchObject({ listingComplete: true, detailsComplete: true });
    expect(calls.applied).toHaveLength(2);
    expect(calls.finalize[0]!.issues.filter((i) => i.code === "schema")).toHaveLength(2);
  });

  it("a posting the server rejects is an issue and the run is not claimed detail-complete", async () => {
    const { ingest, calls } = fakeIngest({
      applyJobs: async (_runId, jobs) => ({
        applied: jobs.length - 1,
        ...{ invalid: [], bounded: [] },
        missingBlobs: [],
        invalid: [{ postingId: "x", reason: "postingId length 600 is outside 1..512" }],
      }),
    });
    const result = await collectSource(source, meta, options(ingest));
    expect(result.detailsComplete).toBe(false);
    expect(calls.finalize[0]!.issues).toContainEqual(
      expect.objectContaining({ code: "schema", postingId: "x" }),
    );
  });
});

describe("slices", () => {
  it("resumes from the offset a stopped slice returns and clears its plan once closed", async () => {
    const { ingest, calls } = fakeIngest();
    const scratch = memoryScratch();
    const opts = options(ingest, scratch);
    const begun = await begin(opts, { ...meta, source, startedAt: 1 });
    if (!("plan" in begun)) throw new Error("listing failed");
    const plan = begun.plan;
    expect(plan.changed).toHaveLength(2);

    // First slice: exactly one posting may start (concurrency 1), then stop.
    let checks = 0;
    const first = await advance(opts, plan, begun.progress, () => checks++ >= 1);
    expect(first.offset).toBe(1);
    await expect(complete(opts, plan, first)).rejects.toThrow(/1 postings left/);

    const second = await advance(opts, plan, first);
    expect(second.offset).toBe(2);
    const outcome = await complete(opts, plan, second);
    expect(outcome).toMatchObject({ listingComplete: true, detailsComplete: true, changed: 2 });
    expect(calls.applied).toHaveLength(2);

    // The plan is gone from scratch once the run is closed.
    expect(await scratch.get(`work/${meta.runId}/plan.json`)).toBeNull();
  });

  it("a plan survives the round trip through scratch (the Worker's continuation path)", async () => {
    const { ingest } = fakeIngest();
    const scratch = memoryScratch();
    const begun = await begin(options(ingest, scratch), { ...meta, source, startedAt: 1 });
    if (!("plan" in begun)) throw new Error("listing failed");
    await savePlan(scratch, begun.plan);
    const loaded: Plan = await loadPlan(scratch, meta.runId);
    expect(loaded.changed.map((c) => c.posting.id)).toEqual(
      begun.plan.changed.map((c) => c.posting.id),
    );
    expect(loaded.seenIds).toEqual(begun.plan.seenIds);
  });

  it("a failed apply leaves the offset where it was, so a retry does the same postings again", async () => {
    let fail = true;
    const { ingest, calls } = fakeIngest({
      applyJobs: async (_runId, jobs) => {
        if (fail) throw new Error("D1 unavailable");
        calls.applied.push(...jobs);
        return { applied: jobs.length, ...{ invalid: [], bounded: [] }, missingBlobs: [] };
      },
    });
    const opts = options(ingest);
    const begun = await begin(opts, { ...meta, source, startedAt: 1 });
    if (!("plan" in begun)) throw new Error("listing failed");
    const before: Progress = { ...begun.progress };
    await expect(advance(opts, begun.plan, before)).rejects.toThrow("D1 unavailable");
    // The caller still holds `before`; nothing was advanced, nothing was closed.
    expect(before.offset).toBe(0);
    expect(calls.finalize).toHaveLength(0);
    fail = false;
    const retried = await advance(opts, begun.plan, before);
    expect(retried.offset).toBe(2);
    expect(calls.applied).toHaveLength(2);
  });

  it("the stop check holds for a fresh progress: nothing starts, nothing is recorded", async () => {
    const { ingest, calls } = fakeIngest();
    const opts = options(ingest);
    const begun = await begin(opts, { ...meta, source, startedAt: 1 });
    if (!("plan" in begun)) throw new Error("listing failed");
    const none = await advance(opts, begun.plan, emptyProgress(), () => true);
    expect(none).toMatchObject({ offset: 0 });
    expect(calls.applied).toHaveLength(0);
  });
});

describe("how the first request fails", () => {
  const firstFailure = (fetchImpl: typeof fetch) => {
    const { ingest } = fakeIngest();
    return begin({ ...options(ingest), fetch: fetchImpl }, { ...meta, source, startedAt: 1 });
  };

  it("a 404 on the first request says the board does not exist", async () => {
    const begun = await firstFailure(async () => new Response("", { status: 404 }));
    expect(begun).toMatchObject({
      finished: { listingComplete: false, boardNotFound: true, issues: [{ code: "http" }] },
    });
  });

  it("a redirect off the allowlist is a blocked run, never a board-not-found", async () => {
    const begun = await firstFailure(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://community.workday.com/retired" },
        }),
    );
    expect(begun).toMatchObject({
      finished: { listingComplete: false, boardNotFound: false, issues: [{ code: "blocked" }] },
    });
  });

  it("any other status is a plain failed run, not board-not-found", async () => {
    const begun = await firstFailure(async () => new Response("", { status: 400 }));
    expect(begun).toMatchObject({ finished: { boardNotFound: false, issues: [{ code: "http" }] } });
  });

  it("writes network-failure issue metadata that finalizeSchema accepts", async () => {
    const { ingest, calls } = fakeIngest();
    const result = await collectSource(source, meta, {
      ...options(ingest),
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
      retryDelay: () => 0,
    });
    expect(result.listingComplete).toBe(false);
    expect(result.issues[0]).toMatchObject({ code: "http", retryable: true });
    expect(result.issues[0]?.status).toBeUndefined();
    expect(finalizeSchema.safeParse(calls.finalize[0]).success).toBe(true);
  });

  it("omits status 0 from network and breaker HttpError issues for finalizeSchema", async () => {
    const src: SourceConfig = {
      id: "microsoft:microsoft.com",
      platform: "microsoft",
      key: "microsoft.com",
      company: "Microsoft",
      params: {},
    };
    for (const error of [
      new HttpError("network", "fetch failed", "https://apply.careers.microsoft.com/x"),
      new HttpError(
        "blocked",
        "apply.careers.microsoft.com is refusing requests",
        "https://apply.careers.microsoft.com/x",
        0,
        60_000,
        "apply.careers.microsoft.com",
        true,
      ),
    ]) {
      const http = {
        getText: async () => {
          throw new Error("unexpected getText");
        },
        getJson: async () => {
          throw error;
        },
        postJson: async () => {
          throw new Error("unexpected postJson");
        },
      };
      const issues: Issue[] = [];
      const gen = microsoft.list(src, {
        http,
        maxPostings: 100,
        record: (issue) => void issues.push(issue),
      });
      let next = await gen.next();
      while (!next.done) next = await gen.next();
      expect(next.value.complete).toBe(false);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.status).toBeUndefined();
      const finals = finalizeSchema.safeParse({
        seenIds: [],
        listingComplete: false,
        detailsComplete: false,
        emptyIsAuthoritative: false,
        requests: 1,
        finishedAt: 1,
        issues,
      });
      expect(finals.success).toBe(true);
    }
  });
});

describe("conditional listing", () => {
  const ETAG = 'W/"abc"';
  /** Fake Greenhouse that honors If-None-Match and records the requests it served. */
  function board() {
    const served: { url: string; inm: string | null; status: number }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      const inm = request.headers.get("if-none-match");
      if (!url.pathname.endsWith("/jobs")) {
        served.push({ url: url.pathname, inm, status: 200 });
        return new Response(fx("greenhouse-detail"));
      }
      const status = inm === ETAG ? 304 : 200;
      served.push({ url: url.pathname, inm, status });
      return status === 304
        ? new Response(null, { status, headers: { etag: ETAG } })
        : new Response(fx("greenhouse-list"), { headers: { etag: ETAG } });
    };
    return { fetchImpl, served };
  }
  const stored = (validator: string | null): Partial<Ingest> => ({
    startRun: async () => ({ validator }),
  });
  // The engine versions the validator with the platform and prepare versions; read it off a real run.
  async function tagged() {
    const { fetchImpl } = board();
    const { ingest, calls } = fakeIngest();
    await collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
    return calls.finalize[0]!.validator!;
  }

  it("stores the ETag, versioned, after a complete run", async () => {
    expect(await tagged()).toMatch(/^\d+\.\d+\|W\/"abc"$/);
  });

  it("an unchanged board costs one request: no diff, no details, no uploads, run still recorded", async () => {
    const validator = await tagged();
    const { fetchImpl, served } = board();
    const diffs: unknown[] = [];
    const { ingest, calls } = fakeIngest({
      ...stored(validator),
      diff: async (...args) => {
        diffs.push(args);
        return [];
      },
    });
    const result = await collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
    expect(served).toEqual([{ url: "/v1/boards/stripe/jobs", inm: ETAG, status: 304 }]);
    expect(diffs).toEqual([]);
    expect(calls.applied).toEqual([]);
    expect(result).toMatchObject({
      listingComplete: true,
      detailsComplete: true,
      notModified: true,
      seenIds: [],
      requests: 1,
      changed: 0,
      validator,
    });
    expect(calls.finalize).toHaveLength(1);
  });

  it("a changed board is listed in full and stores the new validator", async () => {
    const old = (await tagged()).replace(ETAG, 'W/"old"');
    const { fetchImpl, served } = board();
    const { ingest, calls } = fakeIngest(stored(old));
    const result = await collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
    expect(served[0]).toMatchObject({ inm: 'W/"old"', status: 200 });
    expect(result).toMatchObject({ notModified: false, changed: 2 });
    expect(calls.finalize[0]!.seenIds.length).toBeGreaterThan(0);
  });

  it("a validator from other platform or prepare versions is not sent (a map change re-fetches)", async () => {
    const validator = (await tagged()).replace(/^\d+\.\d+/, "0.0");
    const { fetchImpl, served } = board();
    const { ingest } = fakeIngest(stored(validator));
    const result = await collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
    expect(served[0]).toMatchObject({ inm: null, status: 200 });
    expect(result).toMatchObject({ notModified: false, changed: 2 });
  });

  it("a 304 nobody asked for fails the run and never claims a complete listing", async () => {
    const fetchImpl: typeof fetch = async () => new Response(null, { status: 304 });
    const { ingest } = fakeIngest(stored(null));
    const result = await collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
    expect(result).toMatchObject({ listingComplete: false, notModified: false });
  });

  it("a failed listing sends no validator for the server to keep", async () => {
    const validator = await tagged();
    const fetchImpl: typeof fetch = async () => new Response("boom", { status: 500 });
    const { ingest } = fakeIngest(stored(validator));
    const result = await collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
    expect(result).toMatchObject({ listingComplete: false, notModified: false });
    expect(result.validator ?? null).toBeNull();
  });
});

it.each(["listing", "detail"])(
  "persists structured HTTP retry metadata from a failed %s",
  async (phase) => {
    const { ingest, calls } = fakeIngest();
    const board =
      phase === "listing"
        ? source
        : { id: "bamboohr:big", platform: "bamboohr", key: "big", company: "Big", params: {} };
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (phase === "detail" && url.pathname.endsWith("/careers/list"))
        return new Response(fx("bamboohr-list"));
      return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
    };
    await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      limiter: createHostLimiter(),
    });
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({ retryable: true, status: 429, retryAfterMs: 0 }),
    );
    expect(calls.finalize[0]?.detailsComplete).toBe(false);
  },
);
