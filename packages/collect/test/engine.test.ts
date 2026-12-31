import { readFileSync } from "node:fs";
import { PREPARE_VERSION } from "@tallo/catalog";
import {
  type Finalize,
  type FinalizeResult,
  finalizeSchema,
  type Issue,
  type JobFacts,
  type Json,
  type SourceConfig,
} from "@tallo/contracts";
import { createHostLimiter, HttpError } from "@tallo/http";
import { microsoft, platformFor, platforms } from "@tallo/platforms";
import { describe, expect, it } from "vitest";
import {
  collectSource,
  DETAIL_REQUESTS_PER_POSTING,
  type DetailCache,
  type EngineOptions,
  type Ingest,
  inThreadCpu,
  MAX_RUN_MS,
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

type Postings = { id: string; hash: string }[];

/**
 * An in-memory ingest. \`diff\` stands in for the server's diff (default: every posting changed); \`syncRun\` records an
 * unchanged board through \`finalize\`, so every outcome is in \`calls.finalize\`.
 */
function fakeIngest({
  diff = (postings) => postings.map((p) => p.id),
  ...over
}: Partial<Ingest> & { diff?: (postings: Postings) => string[] | Promise<string[]> } = {}) {
  const calls = {
    finalize: [] as Finalize[],
    applied: [] as JobFacts[],
  };
  const blobs = new Set<string>();
  const ingest: Ingest = {
    async syncRun({ run, finish, postings }) {
      const changed = postings ? await diff(postings) : [];
      if (changed.length) return { changed };
      return {
        changed,
        finalized: await this.finalize(run.runId, {
          ...finish,
          seenIds: (postings ?? []).map((p) => p.id),
        }),
      };
    },
    hold: () => () => {},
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

const meta = { runId: "run-engine-0001", runnerId: "test", version: "t", validator: null };
const options = (ingest: Ingest): EngineOptions => ({
  ingest,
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

  it("records why an incomplete listing without a platform issue is partial", async () => {
    platforms.silent = {
      id: "silent",
      version: 1,
      hosts: ["silent.example"],
      validate() {},
      async *list() {
        yield* [] as never[];
        return { complete: false, emptyIsAuthoritative: false };
      },
      map() {
        throw new Error("unused");
      },
    };
    try {
      const board: SourceConfig = {
        id: "silent:silent",
        platform: "silent",
        key: "silent",
        company: "Silent",
        params: {},
      };
      const { ingest, calls } = fakeIngest();
      const result = await collectSource(board, meta, options(ingest));
      expect(result.listingComplete).toBe(false);
      expect(calls.finalize[0]?.issues).toContainEqual(
        expect.objectContaining({
          code: "pagination",
          message: "Listing ended incomplete without a recorded reason",
        }),
      );
    } finally {
      delete platforms.silent;
    }
  });

  it("records why an unproven empty listing is partial", async () => {
    const board: SourceConfig = {
      id: "workable:empty",
      platform: "workable",
      key: "empty",
      company: "Empty",
      params: {},
    };
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ jobs: [] }));
    const { ingest, calls } = fakeIngest();
    const result = await collectSource(board, meta, { ...options(ingest), fetch: fetchImpl });
    expect(result.listingComplete).toBe(true);
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({
        code: "pagination",
        message: "Listing is empty and the platform does not vouch for it",
      }),
    );
  });
});

describe("detail cache", () => {
  const walmart: SourceConfig = {
    id: "walmart:walmart",
    platform: "walmart",
    key: "walmart",
    company: "Walmart",
    params: {},
  };
  const detail = `<script id=__NEXT_DATA__ type="application/json">${JSON.stringify({ props: { pageProps: JSON.parse(fx("walmart-detail")) } })}</script>`;
  const memoryCache = () => {
    const rows = new Map<string, { key: string; detail: Json }>();
    const cache: DetailCache = {
      get: async (s, p, key) => {
        const row = rows.get(`${s}|${p}`);
        return row?.key === key ? row.detail : undefined;
      },
      set: async (s, p, key, value) => void rows.set(`${s}|${p}`, { key, detail: value }),
      retain: (s, ids) => {
        for (const id of rows.keys())
          if (id.startsWith(`${s}|`) && !ids.includes(id.slice(s.length + 1))) rows.delete(id);
      },
    };
    return { cache, rows };
  };
  const run = (ids: string[], cache: DetailCache) => {
    const requests: string[] = [];
    const sitemap = `<urlset>${ids.map((id) => `<url><loc>https://careers.walmart.com/us/en/jobs/${id}</loc></url>`).join("")}</urlset>`;
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requests.push(url.pathname);
      return new Response(url.pathname.endsWith("sitemap.xml") ? sitemap : detail);
    };
    const { ingest, calls } = fakeIngest();
    return collectSource(walmart, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      detailCache: cache,
    }).then((result) => ({ result, calls, requests }));
  };

  it("re-maps a changed posting from its cached detail without asking the source again", async () => {
    const { cache, rows } = memoryCache();
    const first = await run(["R-1"], cache);
    expect(first.requests).toEqual(["/sitemap.xml", "/us/en/jobs/R-1"]);
    // One hash, no versions: the change signal the server stores is the cache key, and the versions travel apart.
    expect(rows.get("walmart:walmart|R-1")?.key).toBe(first.calls.applied[0]?.sourceHash);
    expect(first.calls.finalize[0]?.mapVersion).toBe(
      `${platformFor(walmart).version}.${PREPARE_VERSION}`,
    );
    // The server says R-1 changed again (a version bump): its listing is the same, so no detail request.
    const second = await run(["R-1"], cache);
    expect(second.requests).toEqual(["/sitemap.xml"]);
    expect(second.result).toMatchObject({ listingComplete: true, detailsComplete: true });
    expect(second.calls.applied.map((j) => j.title)).toEqual(
      first.calls.applied.map((j) => j.title),
    );
  });

  it("drops cached details of postings a complete listing no longer has", async () => {
    const { cache, rows } = memoryCache();
    await run(["R-1", "R-2"], cache);
    expect(rows.size).toBe(2);
    await run(["R-2"], cache);
    expect([...rows.keys()]).toEqual(["walmart:walmart|R-2"]);
  });

  it("keeps the cache when a listing comes back empty without proof", async () => {
    const { cache, rows } = memoryCache();
    await run(["R-1"], cache);
    await run([], cache);
    expect([...rows.keys()]).toEqual(["walmart:walmart|R-1"]);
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

describe("run time limit", () => {
  it("stops starting details at the budget, keeps applied postings, and the next run finishes", async () => {
    expect(MAX_RUN_MS).toBe(6 * 3_600_000);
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
    const appliedIds = new Set<string>();
    const { ingest, calls } = fakeIngest({
      diff: (postings) => postings.map((p) => p.id).filter((id) => !appliedIds.has(id)),
    });
    const stateful = {
      ...ingest,
      applyJobs: async (runId: string, jobs: JobFacts[], uploaded: string[]) => {
        for (const job of jobs) appliedIds.add(job.postingId);
        return ingest.applyJobs(runId, jobs, uploaded);
      },
    };
    const first = await collectSource(board, meta, {
      ...options(stateful),
      fetch: fetchImpl,
      detailConcurrency: 1,
      now: () => now,
      maxRunMs: 60_000,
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
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({
        code: "pagination",
        message: expect.stringMatching(/Details stopped at the run time limit after 3 of 8/),
      }),
    );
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
        maxRunMs: 10 * 60_000,
      },
    );
    expect(second).toMatchObject({ listingComplete: true, detailsComplete: true });
    expect(calls.applied).toHaveLength(8);
    expect(calls.finalize[1]?.seenIds).toEqual(result.map((r) => String(r.id)));
  });

  it("stops a listing at the time limit even while it yields nothing", async () => {
    const { ingest, calls } = fakeIngest();
    // The listing request never answers on its own: only the run's deadline ends it.
    const hanging: typeof fetch = (input, init) =>
      new Promise((_, reject) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    const result = await collectSource(source, meta, {
      ...options(ingest),
      fetch: hanging,
      now: () => 1_800_000_000,
      maxRunMs: 50,
    });
    expect(result).toMatchObject({ listingComplete: false, changed: 0 });
    expect(calls.finalize[0]?.issues).toEqual([
      {
        code: "pagination",
        message: "Listing stopped at the run time limit after 0 postings",
      },
    ]);
  });

  it("does not mark a budget stop without any applied posting as progress", async () => {
    let now = 1_800_000_000;
    const { ingest, calls } = fakeIngest({
      diff: async (postings) => {
        now += 100;
        return postings.map((p) => p.id);
      },
    });
    const result = await collectSource(source, meta, {
      ...options(ingest),
      now: () => now,
      maxRunMs: 50_000,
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
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({
        code: "pagination",
        message: expect.stringMatching(/run time limit/),
      }),
    );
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
        maxRunMs: 30_000,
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
      expect(calls.finalize[0]?.issues).toContainEqual(
        expect.objectContaining({
          code: "pagination",
          message: expect.stringMatching(/run time limit/),
        }),
      );
    },
  );

  it("stops listing at the time limit, closes partial and records a pagination issue", async () => {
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
      maxRunMs: 50_000,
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
        message: expect.stringMatching(/run time limit/),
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
      maxRunMs: 60_000,
    });
    expect(calls.finalize[0]?.progressed).toBe(true);
    expect(outcome).toMatchObject({
      listingComplete: false,
      detailsComplete: false,
      progressed: false,
    });
    expect(outcome.stoppedByBudget).toBeUndefined();
  });

  it("never reports an unchanged board as complete when syncRun was a no-op", async () => {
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
      diff: async (postings) => {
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
    // start with the diff, jobs, finalize: no blob check (apply goes first and names only missing descriptions).
    expect(t.ingestCalls).toBe(3);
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
    // Named so a re-map run leaves it to be re-mapped next time.
    expect(calls.finalize[0]!.unappliedIds).toEqual(["x"]);
  });
});

describe("request cap", () => {
  it("stops starting details at the cap: partial, never progress, with a budget issue", async () => {
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const result8 = Array.from({ length: 8 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: 8 }, result: result8 }));
      return new Response(fx("bamboohr-detail"));
    };
    const { ingest, calls } = fakeIngest();
    // One listing request, then two details; the third detail would pass the cap.
    const result = await collectSource(board, meta, {
      ...options(ingest),
      fetch: fetchImpl,
      maxRequests: 3,
    });
    expect(result).toMatchObject({ listingComplete: false, detailsComplete: false, requests: 3 });
    expect(result.progressed).toBeUndefined();
    expect(result.stoppedByBudget).toBeUndefined();
    expect(calls.applied).toHaveLength(2);
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({ code: "budget", message: expect.stringMatching(/request cap/) }),
    );
  });

  it("the default details cap never trips on a detail that retries to its limit", async () => {
    const board: SourceConfig = {
      id: "bamboohr:big",
      platform: "bamboohr",
      key: "big",
      company: "Big",
      params: {},
    };
    const template = JSON.parse(fx("bamboohr-list")).result[0];
    const rows = Array.from({ length: 3 }, (_, i) => ({ ...template, id: String(1000 + i) }));
    let details = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: 3 }, result: rows }));
      details++;
      return new Response(fx("bamboohr-detail"));
    };
    const normal = fakeIngest();
    expect(
      await collectSource(board, meta, { ...options(normal.ingest), fetch: fetchImpl }),
    ).toMatchObject({ listingComplete: true, detailsComplete: true, requests: 4 });

    // Every detail fails after three inline retries: failed details, never the cap (retries are not counted).
    const failing: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/careers/list"))
        return new Response(JSON.stringify({ meta: { totalCount: 3 }, result: rows }));
      details++;
      return new Response("{}", { status: 500 });
    };
    const retried = fakeIngest();
    const result = await collectSource(board, meta, { ...options(retried.ingest), fetch: failing });
    expect(result.requests).toBe(4);
    expect(result.requests).toBeLessThan(1 + 3 * DETAIL_REQUESTS_PER_POSTING);
    expect(retried.calls.finalize[0]?.issues.filter((i) => i.code === "detail")).toHaveLength(3);
    expect(retried.calls.finalize[0]?.issues.some((i) => i.code === "budget")).toBe(false);
    expect(details).toBe(15);
  });

  it("stops a listing at the cap without closing anything", async () => {
    const { ingest, calls } = fakeIngest();
    const result = await collectSource(source, meta, { ...options(ingest), maxRequests: 0 });
    expect(result).toMatchObject({ listingComplete: false, seenIds: [], requests: 0 });
    expect(calls.finalize[0]?.issues).toContainEqual(expect.objectContaining({ code: "budget" }));
  });
});

describe("upload failure", () => {
  it("finalizes partial with the failure and closes nothing", async () => {
    const { ingest, calls } = fakeIngest({
      applyJobs: async () => {
        throw new Error("D1 unavailable");
      },
    });
    const result = await collectSource(source, meta, options(ingest));
    expect(result).toMatchObject({ listingComplete: false, seenIds: [], changed: 0 });
    expect(calls.finalize).toHaveLength(1);
    expect(calls.finalize[0]?.issues).toContainEqual(
      expect.objectContaining({ code: "http", message: "Upload failed: D1 unavailable" }),
    );
  });
});

describe("lease", () => {
  const holding = (over: Parameters<typeof fakeIngest>[0] = {}) => {
    const leases = { held: [] as string[], released: 0 };
    const fake = fakeIngest({
      hold: (runId) => {
        leases.held.push(runId);
        return () => void leases.released++;
      },
      ...over,
    });
    return { ...fake, leases };
  };

  it("holds the run's lease while a changed board's details run, and releases it after finalize", async () => {
    const { ingest, calls, leases } = holding();
    const finalize = ingest.finalize;
    ingest.finalize = async (runId, body) => {
      expect(leases.released).toBe(0);
      return finalize(runId, body);
    };
    await collectSource(source, meta, options(ingest));
    expect(leases).toEqual({ held: [meta.runId], released: 1 });
    expect(calls.finalize).toHaveLength(1);
  });

  it("an unchanged board holds no lease: its run is recorded finished in the call that starts it", async () => {
    const { ingest, leases } = holding({ diff: () => [] });
    await collectSource(source, meta, options(ingest));
    expect(leases).toEqual({ held: [], released: 0 });
  });

  it("a lapsed lease is logged and does not fail the run", async () => {
    const warned: unknown[] = [];
    const { ingest } = fakeIngest({
      hold: (_runId, onLapse) => {
        onLapse("heartbeat failed: api down");
        return () => {};
      },
    });
    const result = await collectSource(source, meta, {
      ...options(ingest),
      log: { ...log, warn: (obj, msg) => void warned.push([msg, obj]) },
    });
    expect(result).toMatchObject({ listingComplete: true, detailsComplete: true });
    expect(warned).toContainEqual([
      "lease lapsed",
      expect.objectContaining({ runId: meta.runId, reason: "heartbeat failed: api down" }),
    ]);
  });
});

describe("how the first request fails", () => {
  const firstFailure = (fetchImpl: typeof fetch) => {
    const { ingest } = fakeIngest();
    return collectSource(source, meta, { ...options(ingest), fetch: fetchImpl });
  };

  it("a 404 on the first request says the board does not exist", async () => {
    const result = await firstFailure(async () => new Response("", { status: 404 }));
    expect(result).toMatchObject({
      listingComplete: false,
      boardNotFound: true,
      issues: [{ code: "http" }],
    });
  });

  it("a redirect off the allowlist is a blocked run, never a board-not-found", async () => {
    const result = await firstFailure(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://community.workday.com/retired" },
        }),
    );
    expect(result).toMatchObject({
      listingComplete: false,
      boardNotFound: false,
      issues: [{ code: "blocked" }],
    });
  });

  it("any other status is a plain failed run, not board-not-found", async () => {
    const result = await firstFailure(async () => new Response("", { status: 400 }));
    expect(result).toMatchObject({ boardNotFound: false, issues: [{ code: "http" }] });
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
      // The sitemap answers; the newest search page fails with the error under test.
      const http = {
        getText: async (url: string) => ({ status: 200, url, data: "<urlset></urlset>" }),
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
  /** The run as a collector starts it with the validator the board stored. */
  const stored = (validator: string | null) => ({ ...meta, validator });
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
      diff: async (...args) => {
        diffs.push(args);
        return [];
      },
    });
    const result = await collectSource(source, stored(validator), {
      ...options(ingest),
      fetch: fetchImpl,
    });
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
    const { ingest, calls } = fakeIngest();
    const result = await collectSource(source, stored(old), {
      ...options(ingest),
      fetch: fetchImpl,
    });
    expect(served[0]).toMatchObject({ inm: 'W/"old"', status: 200 });
    expect(result).toMatchObject({ notModified: false, changed: 2 });
    expect(calls.finalize[0]!.seenIds.length).toBeGreaterThan(0);
  });

  it("a validator from other platform or prepare versions is not sent (a map change re-fetches)", async () => {
    const validator = (await tagged()).replace(/^\d+\.\d+/, "0.0");
    const { fetchImpl, served } = board();
    const { ingest } = fakeIngest();
    const result = await collectSource(source, stored(validator), {
      ...options(ingest),
      fetch: fetchImpl,
    });
    expect(served[0]).toMatchObject({ inm: null, status: 200 });
    expect(result).toMatchObject({ notModified: false, changed: 2 });
  });

  it("a 304 nobody asked for fails the run and never claims a complete listing", async () => {
    const fetchImpl: typeof fetch = async () => new Response(null, { status: 304 });
    const { ingest } = fakeIngest();
    const result = await collectSource(source, stored(null), {
      ...options(ingest),
      fetch: fetchImpl,
    });
    expect(result).toMatchObject({ listingComplete: false, notModified: false });
  });

  it("a failed listing sends no validator for the server to keep", async () => {
    const validator = await tagged();
    const fetchImpl: typeof fetch = async () => new Response("boom", { status: 500 });
    const { ingest } = fakeIngest();
    const result = await collectSource(source, stored(validator), {
      ...options(ingest),
      fetch: fetchImpl,
    });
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
