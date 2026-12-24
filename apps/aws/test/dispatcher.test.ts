import { describe, expect, it } from "vitest";
import { type DispatchClaim, runDispatch, type SourceRow } from "../src/dispatcher.ts";
import { dayPk, daySk, runIdFor, sourcePk, sourceSk } from "../src/keys.ts";
import { silentLogger } from "../src/logger.ts";
import { MemoryStore } from "./helpers.ts";

const nowMs = Date.UTC(2026, 11, 14, 8, 0, 0);
const nowSec = Math.floor(nowMs / 1000);

const sources: SourceRow[] = [
  {
    id: "greenhouse:older",
    platform: "greenhouse",
    key: "older",
    company: "Older",
    params: {},
    status: "active",
    nextDueAt: nowSec - 300,
  },
  {
    id: "lever:next",
    platform: "lever",
    key: "next",
    company: "Next",
    params: {},
    status: "active",
    nextDueAt: nowSec - 100,
  },
  {
    id: "ashby:future",
    platform: "ashby",
    key: "future",
    company: "Future",
    params: {},
    status: "active",
    nextDueAt: nowSec + 300,
  },
  {
    id: "greenhouse:local",
    platform: "greenhouse",
    key: "local",
    company: "Local",
    params: { egress: "local" },
    status: "active",
    nextDueAt: nowSec - 400,
  },
  {
    id: "oraclecloud:active",
    platform: "oraclecloud",
    key: "active",
    company: "Active",
    status: "active",
    nextDueAt: nowSec - 450,
  },
  {
    id: "greenhouse:dead",
    platform: "greenhouse",
    key: "dead",
    company: "Dead",
    params: {},
    status: "dead",
    nextDueAt: nowSec - 500,
  },
  {
    id: "ashby:claimed",
    platform: "ashby",
    key: "claimed",
    company: "Claimed",
    params: {},
    status: "active",
    nextDueAt: nowSec - 200,
  },
];

describe("dispatcher", () => {
  it("selects due active non-local boards in order, claims them and enqueues start messages", async () => {
    const store = new MemoryStore();
    await store.put({ pk: sourcePk("ashby:claimed"), sk: sourceSk, claimUntil: nowSec + 3600 });
    await store.put({ pk: sourcePk("greenhouse:older"), sk: sourceSk, ewmaDurationS: 100 });
    const batches: DispatchClaim[][] = [];
    const summary = await runDispatch({
      store,
      fetchSources: async () => sources,
      sendBatch: async (batch) => {
        batches.push(batch);
        return [];
      },
      log: silentLogger,
      now: () => nowMs,
      maxBoards: 2,
      budgetSeconds: 1000,
    });
    expect(summary.due).toBe(3);
    expect(summary.selected).toBe(2);
    expect(summary.enqueued).toBe(2);
    expect(summary.skipped).toBe(1);
    expect(summary.budgetExhausted).toBe(false);
    expect(summary.capReached).toBe(false);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((c) => c.sourceId)).toEqual(["greenhouse:older", "lever:next"]);
    const bodies = batches[0]!.map((c) => JSON.parse(c.body));
    expect(bodies[0].kind).toBe("start");
    expect(bodies[0].source.id).toBe("greenhouse:older");
    expect(bodies[0].runId).toBe(runIdFor("greenhouse:older", "2026-12-14"));
    expect(store.items.get(`${sourcePk("greenhouse:older")}|${sourceSk}`)?.queuedRunId).toBe(
      runIdFor("greenhouse:older", "2026-12-14"),
    );
    const day = store.items.get(`${dayPk("2026-12-14")}|${daySk}`);
    expect(day?.selected).toBe(2);
    expect(day?.enqueued).toBe(2);
    expect(day?.budgetUsedSeconds).toBe(144);
  });

  it("stops at the daily worker-seconds budget and records it", async () => {
    const store = new MemoryStore();
    const summary = await runDispatch({
      store,
      fetchSources: async () => sources.slice(0, 2),
      sendBatch: async () => [],
      log: silentLogger,
      now: () => nowMs,
      maxBoards: 10,
      budgetSeconds: 30,
    });
    expect(summary.selected).toBe(1);
    expect(summary.budgetExhausted).toBe(true);
    expect(summary.enqueued).toBe(1);
    expect(store.items.get(`${dayPk("2026-12-14")}|${daySk}`)?.budgetExhausted).toBe(true);
  });

  it("stops at max boards and records capReached", async () => {
    const store = new MemoryStore();
    const summary = await runDispatch({
      store,
      fetchSources: async () => sources.slice(0, 2),
      sendBatch: async () => [],
      log: silentLogger,
      now: () => nowMs,
      maxBoards: 1,
      budgetSeconds: 1000,
    });
    expect(summary.selected).toBe(1);
    expect(summary.capReached).toBe(true);
  });

  it("is idempotent within the claim window", async () => {
    const store = new MemoryStore();
    const runtime = {
      store,
      fetchSources: async () => sources.slice(0, 2),
      sendBatch: async () => [],
      log: silentLogger,
      now: () => nowMs,
      maxBoards: 10,
      budgetSeconds: 1000,
    };
    const first = await runDispatch(runtime);
    expect(first.enqueued).toBe(2);
    const second = await runDispatch(runtime);
    expect(second.enqueued).toBe(0);
    expect(second.skipped).toBe(2);
  });

  it("releases claims when a send batch fails", async () => {
    const store = new MemoryStore();
    await expect(
      runDispatch({
        store,
        fetchSources: async () => sources.slice(0, 1),
        sendBatch: async (batch) => [batch[0]!.id],
        log: silentLogger,
        now: () => nowMs,
        maxBoards: 10,
        budgetSeconds: 1000,
      }),
    ).rejects.toThrow(/SendMessageBatch failed/);
    const state = store.items.get(`${sourcePk("greenhouse:older")}|${sourceSk}`);
    expect(state?.claimUntil).toBe(0);
  });

  it("orders equal-due boards by numeric lastCompleteRunAt, not as strings", async () => {
    const matched = { platform: "greenhouse", params: {}, status: "active", nextDueAt: 5 };
    const rows: SourceRow[] = [
      {
        ...matched,
        id: "greenhouse:newer",
        key: "newer",
        company: "Newer",
        lastCompleteRunAt: 1_000,
      },
      {
        ...matched,
        id: "greenhouse:older",
        key: "older",
        company: "Older",
        lastCompleteRunAt: 900,
      },
    ];
    const batches: DispatchClaim[][] = [];
    await runDispatch({
      store: new MemoryStore(),
      fetchSources: async () => rows,
      sendBatch: async (batch) => {
        batches.push(batch);
        return [];
      },
      log: silentLogger,
      now: () => nowMs,
      maxBoards: 10,
      budgetSeconds: 1000,
    });
    expect(batches[0]!.map((claim) => claim.sourceId)).toEqual([
      "greenhouse:older",
      "greenhouse:newer",
    ]);
  });

  it("derives a stable run id per source and UTC date", () => {
    expect(runIdFor("greenhouse:acme", "2026-12-14")).toBe(
      runIdFor("greenhouse:acme", "2026-12-14"),
    );
    expect(runIdFor("greenhouse:acme", "2026-12-14")).not.toBe(
      runIdFor("greenhouse:acme", "2026-12-15"),
    );
    expect(runIdFor("greenhouse:acme", "2026-12-14").length).toBeLessThanOrEqual(64);
  });
});
