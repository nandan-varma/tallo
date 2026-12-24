import { describe, expect, it } from "vitest";
import { runCompaction } from "../src/compactor.ts";
import { runPk, runSk, sourcePk, sourceSk, utcDate } from "../src/keys.ts";
import { decodeNdjson } from "../src/landing.ts";
import { silentLogger } from "../src/logger.ts";
import { readParquet } from "../src/parquet.ts";
import { handleMessage, type WorkerRuntime, type WorkMessage } from "../src/worker.ts";
import {
  FakeIngest,
  fakeGreenhouseFetch,
  greenhouseSource,
  MemoryObjects,
  MemoryStore,
} from "./helpers.ts";

const nowMs = Date.UTC(2026, 11, 14, 8, 0, 0);
const nowSec = Math.floor(nowMs / 1000);
const runDate = utcDate(nowSec);

function makeRuntime(overrides: Partial<WorkerRuntime> = {}) {
  const store = new MemoryStore();
  const objects = new MemoryObjects();
  const ingest = new FakeIngest();
  const sent: WorkMessage[] = [];
  const requests: { url: string }[] = [];
  const runtime: WorkerRuntime = {
    store,
    objects,
    ingest,
    queue: {
      send: async (message) => {
        sent.push(message);
      },
    },
    config: {
      landingPrefix: "landing",
      slicePostings: 100,
      sliceSeconds: 480,
      maxSlices: 2,
      collectorVersion: "test",
      runnerId: "aws-test",
    },
    log: silentLogger,
    now: () => nowMs,
    fetch: fakeGreenhouseFetch(requests),
    retryDelay: () => 0,
    ...overrides,
  };
  return { runtime, store, objects, ingest, sent, requests };
}

const startMessage: WorkMessage = {
  kind: "start",
  runId: "aws-20261214-greenhouse-acme",
  runDate,
  source: greenhouseSource,
  slices: 0,
};

describe("worker", () => {
  it("collects a board through the engine and writes landing, ledger and dedupe keys", async () => {
    const { runtime, store, objects, ingest, sent, requests } = makeRuntime();
    const summary = await handleMessage(startMessage, runtime);
    expect(summary.outcome).toBe("complete");
    expect(summary.listed).toBe(2);
    expect(summary.changed).toBe(2);
    expect(requests.length).toBe(1);
    expect(sent).toHaveLength(0);
    expect(ingest.jobs.get("greenhouse:acme")?.size).toBe(2);

    const keys = objects.keys();
    expect(keys.some((k) => k.includes("/postings/"))).toBe(true);
    expect(keys.some((k) => k.includes("/observations/"))).toBe(true);
    expect(keys.some((k) => k.includes("/runs/"))).toBe(true);

    const postingsKey = keys.find((k) => k.includes("/postings/"))!;
    const postings = decodeNdjson("postings", (await objects.get(postingsKey))!);
    expect(postings).toHaveLength(2);
    expect(postings.map((p) => p.posting_id).sort()).toEqual(["101", "102"]);
    expect(postings[0]!.raw_posting_json).toContain('"listing"');
    expect(JSON.parse(String(postings[0]!.raw_posting_json)).id).toBeTruthy();

    const runRowKey = keys.find((k) => k.includes("/runs/"))!;
    const runRows = decodeNdjson("runs", (await objects.get(runRowKey))!);
    expect(runRows).toHaveLength(1);
    expect(runRows[0]).toMatchObject({
      outcome: "complete",
      listing_complete: true,
      listed: 2,
      changed: 2,
      closed: 1,
    });

    const runItem = store.items.get(`${runPk(startMessage.runId)}|${runSk}`);
    expect(runItem?.outcome).toBe("complete");
    expect(runItem?.listed).toBe(2);
    expect(Number(runItem?.ttl)).toBeGreaterThan(nowSec);
    const sourceItem = store.items.get(`${sourcePk("greenhouse:acme")}|${sourceSk}`);
    expect(sourceItem?.lastStatus).toBe("complete");
    expect(sourceItem?.activeRunId).toBeNull();
    expect(typeof sourceItem?.ewmaDurationS).toBe("number");
    const dedupeItems = store.entries().filter((item) => String(item.pk).startsWith("DEDUPE#"));
    expect(dedupeItems).toHaveLength(2);
    expect(Number(dedupeItems[0]!.ttl)).toBe(nowSec + 45 * 86400);

    const compact = await runCompaction({
      objects,
      landingPrefix: "landing",
      rawPrefix: "raw",
      log: silentLogger,
    });
    expect(compact.filesWritten).toBe(3);
    expect(compact.rowsWritten).toBe(5);
    expect(compact.landingDeleted).toBe(3);
    expect(objects.keys().filter((k) => k.startsWith("landing/"))).toHaveLength(0);
    const rawPostings = await readParquet(
      "postings",
      (await objects.get("raw/postings/platform=greenhouse/date=2026-12-14/part-00000.parquet"))!,
    );
    expect(rawPostings).toHaveLength(2);
    expect(rawPostings.map((r) => r.title).sort()).toEqual([
      "Backend Engineer",
      "Platform Engineer",
    ]);
    const rawRuns = await readParquet(
      "runs",
      (await objects.get("raw/runs/platform=greenhouse/date=2026-12-14/part-00000.parquet"))!,
    );
    expect(rawRuns[0]!.outcome).toBe("complete");
  });

  it("slices changed postings across messages and finishes from the stored plan", async () => {
    const { runtime, store, objects, sent } = makeRuntime();
    runtime.config = { ...runtime.config, slicePostings: 1 };
    const first = await handleMessage(startMessage, runtime);
    expect(first.outcome).toBe("continued");
    expect(first.offset).toBe(1);
    expect(first.of).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.kind).toBe("slice");
    if (sent[0]!.kind === "slice") {
      expect(sent[0]!.progress.offset).toBe(1);
      expect("rawTail" in sent[0]!.progress).toBe(false);
    }
    expect(await objects.get(`work/${startMessage.runId}/plan.json`)).not.toBeNull();
    const slice = sent[0]!;
    const second = await handleMessage(slice, runtime);
    expect(second.outcome).toBe("complete");
    expect(second.changed).toBe(2);
    expect(await objects.get(`work/${startMessage.runId}/plan.json`)).toBeNull();

    const compact = await runCompaction({
      objects,
      landingPrefix: "landing",
      rawPrefix: "raw",
      log: silentLogger,
    });
    expect(compact.filesWritten).toBe(3);
    const rawPostings = await readParquet(
      "postings",
      (await objects.get("raw/postings/platform=greenhouse/date=2026-12-14/part-00000.parquet"))!,
    );
    expect(rawPostings).toHaveLength(2);
    const rawObservations = await readParquet(
      "observations",
      (await objects.get(
        "raw/observations/platform=greenhouse/date=2026-12-14/part-00000.parquet",
      ))!,
    );
    expect(rawObservations).toHaveLength(2);
    const sourceItem = store.items.get(`${sourcePk("greenhouse:acme")}|${sourceSk}`);
    expect(sourceItem?.lastStatus).toBe("complete");
  });

  it("skips local-egress boards and records busy runs without failing", async () => {
    const local = makeRuntime();
    const skipped = await handleMessage(
      {
        ...startMessage,
        source: { ...greenhouseSource, params: { egress: "local" } },
      },
      local.runtime,
    );
    expect(skipped.outcome).toBe("skipped");
    expect(local.objects.keys()).toHaveLength(0);

    const busy = makeRuntime();
    busy.ingest.busy = true;
    const result = await handleMessage(startMessage, busy.runtime);
    expect(result.outcome).toBe("busy");
    expect(busy.store.items.get(`${sourcePk("greenhouse:acme")}|${sourceSk}`)?.lastStatus).toBe(
      "busy",
    );
    expect(busy.objects.keys()).toHaveLength(0);
  });

  it("finalizes partial at once when the breaker refuses details, without enqueueing a slice", async () => {
    const board = {
      id: "smartrecruiters:big",
      platform: "smartrecruiters",
      key: "big",
      company: "Big",
      params: {},
    };
    const jobs = Array.from({ length: 12 }, (_, i) => ({ id: `posting-${i}`, name: `Job ${i}` }));
    const { runtime, store, objects, ingest, sent } = makeRuntime({
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/postings"))
          return new Response(JSON.stringify({ content: jobs, totalFound: jobs.length }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        return new Response("forbidden", { status: 403 });
      },
    });
    const summary = await handleMessage(
      { ...startMessage, source: board, runId: "aws-refused-01" },
      runtime,
    );
    expect(summary.outcome).toBe("partial");
    expect(sent).toHaveLength(0);
    expect(ingest.finalizeCalls).toBe(1);
    const key = objects.keys().find((k) => k.includes("/runs/"))!;
    expect(decodeNdjson("runs", (await objects.get(key))!)[0]).toMatchObject({
      outcome: "partial",
      listing_complete: false,
      details_complete: false,
      listed: 0,
    });
    const sourceItem = store.items.get(`${sourcePk("smartrecruiters:big")}|${sourceSk}`);
    expect(sourceItem?.lastStatus).toBe("partial");
    expect(sourceItem?.activeRunId).toBeNull();
  });

  it("finalizes a board as partial when the slice limit is reached", async () => {
    const { runtime, objects, sent } = makeRuntime();
    runtime.config = { ...runtime.config, slicePostings: 1, maxSlices: 1 };
    const summary = await handleMessage(startMessage, runtime);
    expect(summary.outcome).toBe("partial");
    expect(sent).toHaveLength(0);
    const key = objects.keys().find((k) => k.includes("/runs/"))!;
    expect(decodeNdjson("runs", (await objects.get(key))!)[0]).toMatchObject({
      details_complete: false,
      listing_complete: false,
    });
  });

  it("does not report complete when finalize says the run was already reaped", async () => {
    const { runtime, objects, ingest } = makeRuntime();
    ingest.finalize = async () => ({
      status: "partial",
      closureApplied: false,
      closed: 0,
      reopened: 0,
      applied: false,
    });
    const summary = await handleMessage(startMessage, runtime);
    expect(summary.outcome).toBe("partial");
    const key = objects.keys().find((k) => k.includes("/runs/"))!;
    const row = decodeNdjson("runs", (await objects.get(key))!)[0]!;
    expect(row).toMatchObject({
      outcome: "partial",
      listing_complete: false,
      details_complete: false,
    });
    expect(String(row.issues_json)).toMatch(/no longer running/);
  });
});
