import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outcome } from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import type { SourceState } from "../src/due.ts";
import { duePlan, planSweep } from "../src/sweep/board.ts";
import { Sweep, sweepPaths, type Timing } from "../src/sweep/controller.ts";
import {
  type BoardChoices,
  buildIndex,
  noChoices,
  parseChoices,
  readChoices,
  summarize,
} from "../src/sweep/freshness.ts";
import { TUNING } from "../src/sweep/lane.ts";
import type { LaneDef } from "../src/sweep/settings.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const DAY = 86_400;
const board = (platform: string, key: string): SourceConfig => ({
  id: `${platform}:${key}`,
  platform,
  key,
  company: key,
  params: {},
});
const lanes: LaneDef[] = ["a", "b"].map((name) => ({
  name,
  platforms: [name],
  heavy: false,
  settings: {
    concurrency: 1,
    ceiling: 1,
    perHost: 2,
    perHostCeiling: 2,
    gapMs: 0,
    paused: false,
    enabled: true,
  },
}));
const ago = (days: number) => NOW / 1000 - days * DAY;
const row = (days: number | null, over: Partial<SourceState> = {}): SourceState => ({
  id: "",
  company: "",
  status: "active",
  consecutiveFailures: 0,
  lastRunAt: null,
  lastCompleteRunAt: days === null ? null : ago(days),
  lastStatus: "complete",
  lastPostingsAt: days === null ? null : ago(days),
  listingValidator: null,
  ...over,
});

describe("catalogue freshness", () => {
  const configured = [
    board("a", "fresh"),
    board("a", "week"),
    board("a", "old"),
    board("b", "gone"),
    board("b", "never"),
    board("b", "dead"),
    board("b", "skipped"),
    board("zzz", "nolane"),
  ];
  const state = new Map<string, SourceState>([
    ["a:fresh", row(0.2)],
    ["a:week", row(5)],
    ["a:old", row(11)],
    ["b:gone", row(20)],
    ["b:never", row(null)],
    ["b:dead", row(30, { status: "dead" })],
    ["b:skipped", row(40)],
    ["zzz:nolane", row(100, { id: "zzz:nolane" })],
  ]);
  const choices: BoardChoices = { pinned: new Set(["a:old"]), skipped: new Set(["b:skipped"]) };

  it("indexes every board with its lane, time and choices", () => {
    const index = buildIndex(configured, state, lanes, choices);
    expect(index).toHaveLength(8);
    expect(index[2]).toMatchObject({ source: "a:old", lane: "a", pinned: true, skipped: false });
    expect(index[2]?.lastCompletedAt).toBe(new Date(ago(11) * 1000).toISOString());
    expect(index[4]).toMatchObject({ lane: "b", lastCompletedAt: null });
    expect(index[5]?.dead).toBe(true);
    expect(index[7]?.lane).toBeNull();
  });

  it("treats a retiring board like dead in the index and due plan", () => {
    const candidates = [board("a", "retiring")];
    const retiring = new Map<string, SourceState>([["a:retiring", row(1, { status: "retiring" })]]);
    const index = buildIndex(candidates, retiring, lanes, noChoices());
    expect(index[0]?.dead).toBe(true);
    const summary = summarize(index, NOW);
    expect(summary).toMatchObject({ total: 0, dead: 1 });
    const plan = duePlan(candidates, retiring, lanes, { staleHours: 20, now: NOW });
    expect(plan.lanes.a?.dueAt.every((n) => n === 0)).toBe(true);
  });

  it("buckets by age, finds the oldest and median, and leaves skipped, dead and laneless boards out", () => {
    const f = summarize(buildIndex(configured, state, lanes, choices), NOW);
    expect(f.total).toBe(5);
    expect(f.unlaned).toBe(1);
    // Due at 20 h: week, old, gone and never; the fresh one is not.
    expect(f.dueNow).toBe(4);
    expect(f.staleHours).toBe(20);
    expect(f.skipped).toBe(1);
    expect(f.dead).toBe(1);
    expect(f.buckets).toEqual({
      lt1d: 1,
      d1to3: 0,
      d3to7: 1,
      d7to10: 0,
      d10to14: 1,
      d14plus: 1,
      never: 1,
    });
    expect(f.oldestCompletedAt).toBe(new Date(ago(20) * 1000).toISOString());
    // Completed 20, 11, 5 and 0.2 days ago: the median is the lower middle one, 11.
    expect(f.medianCompletedAt).toBe(new Date(ago(11) * 1000).toISOString());
    expect(f.lanes.a?.total).toBe(3);
    expect(f.lanes.a?.oldestCompletedAt).toBe(new Date(ago(11) * 1000).toISOString());
    expect(f.lanes.b?.buckets.d14plus).toBe(1);
    expect(f.lanes.b?.buckets.never).toBe(1);
    expect(f.lanes.none).toBeUndefined();
  });

  it("leaves configured boards the server has not registered out of the index", () => {
    const configured = [board("a", "registered"), board("a", "retired")];
    const state = new Map<string, SourceState>([["a:registered", row(1, { id: "a:registered" })]]);
    const index = buildIndex(configured, state, lanes, noChoices());
    expect(index.map((e) => e.source)).toEqual(["a:registered"]);
  });

  it("says nothing is complete when no board ever was", () => {
    const state = new Map<string, SourceState>([
      ["a:x", row(null, { id: "a:x", lastStatus: "complete" })],
    ]);
    const f = summarize(buildIndex([board("a", "x")], state, lanes, noChoices()), NOW);
    expect(f.oldestCompletedAt).toBeNull();
    expect(f.medianCompletedAt).toBeNull();
    expect(f.p90CompletedAt).toBeNull();
    expect(f.failing).toBe(1);
    expect(f.buckets.never).toBe(1);
  });

  it("measures the 90th percentile so a few failing boards do not make the whole lane stale", () => {
    const boards = [
      ...Array.from({ length: 9 }, (_, i) => board("a", `fresh${i}`)),
      board("a", "stuck"),
    ];
    const state = new Map<string, SourceState>(
      boards.map((b) => [
        b.id,
        row(b.key === "stuck" ? 20 : 0.1, {
          id: b.id,
          ...(b.key === "stuck" ? { lastStatus: "failed" } : {}),
        }),
      ]),
    );
    const f = summarize(buildIndex(boards, state, lanes, noChoices()), NOW);
    expect(f.oldestCompletedAt).toBe(new Date(ago(20) * 1000).toISOString());
    expect(f.p90CompletedAt).toBe(new Date(ago(0.1) * 1000).toISOString());
    expect(f.failing).toBe(1);
    expect(f.lanes.a?.oldestCompletedAt).toBe(new Date(ago(20) * 1000).toISOString());
    expect(f.lanes.a?.p90CompletedAt).toBe(new Date(ago(0.1) * 1000).toISOString());
    expect(f.lanes.a?.failing).toBe(1);
  });

  it("plans a pass without skipped boards and with pinned ones first", () => {
    const work = planSweep(configured, state, lanes, {
      staleHours: 20,
      now: NOW,
      choices: { pinned: new Set(["a:fresh", "a:old"]), skipped: new Set(["b:gone"]) },
    });
    // a:fresh is pinned but not due (fresh): pinning orders boards, it never forces a run.
    expect(work.get("a")?.map((b) => b.id)).toEqual(["a:old", "a:week"]);
    expect(work.get("b")?.map((b) => b.id)).not.toContain("b:gone");
  });

  it("uses the heavy interval only for heavy lanes", () => {
    const heavyLane: LaneDef = {
      ...(lanes[0] as LaneDef),
      name: "h",
      platforms: ["workday"],
      heavy: true,
    };
    const lightLane: LaneDef = { ...(lanes[0] as LaneDef), name: "g", platforms: ["greenhouse"] };
    const configured = [board("workday", "w"), board("greenhouse", "g")];
    const state = new Map<string, SourceState>([
      ["workday:w", row(30 / 24)],
      ["greenhouse:g", row(30 / 24)],
    ]);
    const work = planSweep(configured, state, [heavyLane, lightLane], {
      staleHours: 24,
      heavyStaleHours: 48,
      now: NOW,
    });
    expect(work.get("h")?.map((b) => b.id)).toEqual([]);
    expect(work.get("g")?.map((b) => b.id)).toEqual(["greenhouse:g"]);
  });

  it("reads boards.json and refuses a wrong shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "boards-"));
    expect(readChoices(join(dir, "boards.json"))).toEqual(noChoices());
    expect(parseChoices('{"pinned":["a:x"]}').pinned.has("a:x")).toBe(true);
    expect(() => parseChoices('{"pinned":[1]}')).toThrow("pinned must be a list");
    expect(() => parseChoices("[]")).toThrow("must be an object");
  });
});

const fast: Timing = {
  tickMs: 5,
  controlMs: 20,
  statusMs: 40,
  pressurePauseMs: 20,
  recoverMs: 50,
  latencySpikeMs: 15_000,
  bottleneckMs: 60_000,
  learnedSaveMs: 30,
  learnedMaxAgeMs: 7 * 24 * 3_600_000,
  sleptAfterMs: 30_000,
  wakeSettleMs: 30_000,
  refillMs: 50,
  refillRetryMs: 50,
};
const ok = {
  outcome: {
    seenIds: ["p"],
    listingComplete: true,
    detailsComplete: true,
    emptyIsAuthoritative: false,
    requests: 1,
    finishedAt: 0,
    issues: [],
    boardNotFound: false,
    notModified: false,
    changed: 0,
  } as unknown as Outcome,
  cost: { rows: 10, r2Puts: 1 },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("a pass writes the freshness files", () => {
  const configured = [
    board("a", "one"),
    board("a", "two"),
    board("a", "three"),
    board("a", "four"),
  ];

  function setup(run: (id: string) => Promise<typeof ok>) {
    const dir = mkdtempSync(join(tmpdir(), "fresh-"));
    const paths = sweepPaths(dir);
    const registered = new Map<string, SourceState>(
      configured.map((b) => [b.id, row(null, { id: b.id, lastStatus: null })]),
    );
    const index = buildIndex(configured, registered, lanes, noChoices());
    const sweep = new Sweep({
      lanes: [lanes[0] as LaneDef],
      work: new Map([["a", [...configured]]]),
      runBoard: (source) => run(source.id),
      paths,
      index,
      tuning: { ...TUNING, deferBaseMs: 40, deferCapMs: 200, decreaseWindowMs: 10 },
      timing: fast,
      random: () => 0.5,
    });
    return { sweep, paths };
  }

  it("lists every board at the start, then ages them as they complete, and records the pass", async () => {
    const t = setup(async () => ok);
    await t.sweep.run();
    const f = read(t.paths.freshness);
    expect(f.total).toBe(4);
    expect(f.buckets.lt1d).toBe(4);
    expect(f.buckets.never).toBe(0);
    const index = read(t.paths.index) as { source: string; status: string }[];
    expect(index.map((e) => e.status)).toEqual(["complete", "complete", "complete", "complete"]);
    const pass = JSON.parse(readFileSync(t.paths.passes, "utf8").trim());
    expect(pass).toMatchObject({ reason: "finished", due: 4, done: 4, failed: 0, rowsWritten: 40 });
  });

  it("starts with every board never completed", async () => {
    let started = false;
    let seen: { total: number; buckets: { never: number } } | undefined;
    const t = setup(async () => {
      if (!started) {
        started = true;
        seen = read(t.paths.freshness);
      }
      return ok;
    });
    await t.sweep.run();
    expect(seen).toMatchObject({ total: 4, buckets: { never: 4 } });
  });

  it("applies boards.json while running: skips drop boards, pins go first, a bad file is ignored", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = setup(async (id) => {
      order.push(id);
      if (order.length === 1) await gate;
      return ok;
    });
    const done = t.sweep.run();
    await until(() => order.length === 1);
    writeFileSync(t.paths.boards, "{nope");
    await sleep(60);
    expect(t.sweep.events.some((e) => e.includes("boards.json ignored"))).toBe(true);
    writeFileSync(t.paths.boards, JSON.stringify({ pinned: ["a:four"], skipped: ["a:two"] }));
    await until(() => t.sweep.events.some((e) => e.includes("1 dropped from this pass")));
    release();
    await done;
    expect(order).toEqual(["a:one", "a:four", "a:three"]);
    expect(t.sweep.lanes[0]?.due).toBe(3);
    const index = read(t.paths.index) as { source: string; pinned: boolean; skipped: boolean }[];
    expect(index.find((e) => e.source === "a:two")?.skipped).toBe(true);
    expect(index.find((e) => e.source === "a:four")?.pinned).toBe(true);
    expect(read(t.paths.freshness).skipped).toBe(1);
  });
});

describe("duePlan", () => {
  const heavyLane: LaneDef = {
    ...(lanes[0] as LaneDef),
    name: "h",
    platforms: ["workday"],
    heavy: true,
  };
  const lightLane: LaneDef = {
    ...(lanes[0] as LaneDef),
    name: "a",
    platforms: ["a"],
    heavy: false,
  };
  const emptyLane: LaneDef = {
    ...(lanes[0] as LaneDef),
    name: "empty",
    platforms: ["empty"],
    heavy: false,
  };
  const planLanes = [lightLane, heavyLane, emptyLane];
  const nowSec = NOW / 1000;
  const configured = [
    board("a", "failed"),
    board("a", "never"),
    board("a", "skipped"),
    board("a", "empty-backoff"),
    board("workday", "heavy"),
    board("zzz", "unlaned"),
  ];
  const state = new Map<string, SourceState>([
    // Last run failed/partial, with a server back-off ending 5 h from now.
    [
      "a:failed",
      row(10, {
        id: "a:failed",
        lastStatus: "partial",
        nextDueAt: nowSec + 5 * 3600,
      }),
    ],
    // Recently completed but empty for long enough to wait weekly: due when 7 days old (+24 h).
    [
      "a:empty-backoff",
      row(6, {
        id: "a:empty-backoff",
        lastPostingsAt: ago(40),
      }),
    ],
    ["a:skipped", row(30, { id: "a:skipped" })],
    // Heavy board 30 h old: not due at stale 24, due at heavy 48.
    ["workday:heavy", row(30 / 24, { id: "workday:heavy" })],
    ["zzz:unlaned", row(100, { id: "zzz:unlaned" })],
  ]);
  const choices: BoardChoices = {
    pinned: new Set(["a:empty-backoff"]),
    skipped: new Set(["a:skipped"]),
  };

  it("matches planSweep at every hourly offset around now", () => {
    const hours = 48;
    const plan = duePlan(configured, state, planLanes, {
      staleHours: 24,
      heavyStaleHours: 48,
      now: NOW,
      choices,
      hours,
    });
    expect(plan.updatedAt).toBe(new Date(NOW).toISOString());
    expect(plan.staleHours).toBe(24);
    expect(plan.heavyStaleHours).toBe(48);
    expect(plan.hours).toBe(hours);
    expect(Object.keys(plan.lanes)).toEqual(["a", "h", "empty"]);
    expect(plan.lanes.empty).toEqual({
      heavy: false,
      dueAt: new Array(2 * hours + 1).fill(0),
      waitedAt: new Array(2 * hours + 1).fill(0),
    });
    for (let i = 0; i < 2 * hours + 1; i++) {
      const at = NOW + (i - hours) * 3_600_000;
      const work = planSweep(configured, state, planLanes, {
        staleHours: 24,
        heavyStaleHours: 48,
        now: at,
        choices,
      });
      for (const lane of planLanes) {
        expect(plan.lanes[lane.name]?.dueAt[i], `${lane.name} at index ${i}`).toBe(
          work.get(lane.name)?.length ?? 0,
        );
      }
    }
    // Spot-check the interesting offsets.
    expect(plan.lanes.a?.dueAt[hours]).toBe(1); // never-run only
    expect(plan.lanes.a?.dueAt[hours + 5]).toBe(2); // failed (back-off ends) joins
    expect(plan.lanes.a?.dueAt[hours + 24]).toBe(3); // empty-backoff joins
    expect(plan.lanes.h?.dueAt[hours]).toBe(0);
    expect(plan.lanes.h?.dueAt[hours + 18]).toBe(0); // 30 h old is still under 48 h
    expect(plan.lanes.h?.dueAt[hours + 19]).toBe(1); // past 48 h
    // Waits run per board: the never-run board has been due since the window began; the heavy one just joined.
    expect(plan.lanes.a?.waitedAt[hours]).toBe(hours);
    expect(plan.lanes.h?.waitedAt[hours + 19]).toBe(0);
    expect(plan.lanes.h?.waitedAt[hours + 21]).toBe(2);
  });
});
