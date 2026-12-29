import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outcome, Timings } from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";
import { breakerFor, createHostLimiter, HttpError, podKey } from "@tallo/http";
import { platforms, requestHosts } from "@tallo/platforms";
import { afterEach, describe, expect, it } from "vitest";
import { estimateCost, guardedFetch, planSweep, withErrorText } from "../src/sweep/board.ts";
import { classifyError, classifyOutcome } from "../src/sweep/classify.ts";
import {
  LONG_BOARD_MS,
  type Refill,
  type RunBoard,
  Sweep,
  sweepPaths,
  type Timing,
} from "../src/sweep/controller.ts";
import { boardGroup, Lane, TUNING, type Tuning } from "../src/sweep/lane.ts";
import { formatStatus, setControl } from "../src/sweep/report.ts";
import { LANES, type LaneDef, readEdits } from "../src/sweep/settings.ts";
import { bottleneckMessage, LaneTimings, sharesLine } from "../src/sweep/timing.ts";

const board = (platform: string, key: string): SourceConfig => ({
  id: `${platform}:${key}`,
  platform,
  key,
  company: key,
  params: {},
});
const def = (name: string, concurrency: number, gapMs = 0, floorMs?: number): LaneDef => ({
  name,
  platforms: [name],
  heavy: false,
  settings: {
    concurrency,
    ceiling: concurrency,
    perHost: 2,
    perHostCeiling: 4,
    gapMs,
    ...(floorMs === undefined ? {} : { floorMs }),
    paused: false,
    enabled: true,
  },
});
const outcome = (over: Partial<Outcome> = {}): Outcome =>
  ({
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
    ...over,
  }) as Outcome;
const ok = { outcome: outcome(), cost: { rows: 10, r2Puts: 1 } };
const refusedOutcome = (wait: number, host = "api.rippling.com") => ({
  outcome: outcome({
    listingComplete: false,
    issues: [
      {
        code: "blocked",
        message: `${host} refused 3 requests in a row (403 or 429); not asking again for ${Math.ceil(wait / 1000)} s`,
        retryable: false,
        retryAfterMs: wait,
        host,
      } as never,
    ],
  }),
  cost: { rows: 0, r2Puts: 0 },
});
const fast: Timing = {
  tickMs: 5,
  controlMs: 20,
  statusMs: 40,
  pressurePauseMs: 20,
  recoverMs: 50,
  latencySpikeMs: 15_000,
  bottleneckMs: 60,
  learnedSaveMs: 30,
  learnedMaxAgeMs: 7 * 24 * 3_600_000,
  sleptAfterMs: 30_000,
  wakeSettleMs: 30_000,
  refillMs: 50,
  refillRetryMs: 50,
};
const tuning: Tuning = { ...TUNING, deferBaseMs: 40, deferCapMs: 200, decreaseWindowMs: 10 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

let dir = "";
function setup(
  lanes: LaneDef[],
  boards: Record<string, string[]>,
  runBoard: RunBoard,
  extra: {
    tuning?: Tuning;
    timing?: Timing;
    now?: () => number;
    refill?: () => Promise<Refill>;
  } = {},
) {
  dir = mkdtempSync(join(tmpdir(), "sweep-"));
  const paths = sweepPaths(dir);
  const work = new Map(
    Object.entries(boards).map(([lane, keys]) => [lane, keys.map((k) => board(lane, k))]),
  );
  const sweep = new Sweep({
    lanes,
    work,
    runBoard,
    paths,
    tuning: extra.tuning ?? tuning,
    timing: extra.timing ?? fast,
    now: extra.now,
    random: () => 0.5,
    ...(extra.refill ? { refill: extra.refill } : {}),
  });
  const control = (value: unknown) => writeFileSync(paths.control, JSON.stringify(value));
  return { sweep, paths, control, lane: (n: string) => sweep.lanes.find((l) => l.name === n)! };
}
afterEach(() => {
  dir = "";
});

describe("lane coverage", () => {
  it("assigns every registered platform to exactly one lane", () => {
    const assigned = LANES.flatMap((l) => l.platforms);
    expect(new Set(assigned).size).toBe(assigned.length);
    expect([...assigned].sort()).toEqual(Object.keys(platforms).sort());
  });

  it("keeps Workday on several pods under one IP-wide pace", () => {
    const workday = LANES.find((l) => l.name === "workday");
    expect(workday).toMatchObject({
      platforms: ["workday"],
      heavy: true,
      multiHost: true,
      maxRequestsPerSecond: 3,
    });
    expect(workday?.settings).toMatchObject({
      perHost: 1,
      perHostCeiling: 1,
      gapMs: 750,
      floorMs: 750,
    });
  });

  it("pins the Eightfold search hosts to a fixed 1 request a second", () => {
    for (const name of ["microsoft", "starbucks"]) {
      const lane = LANES.find((l) => l.name === name)!;
      expect(lane.settings).toMatchObject({
        concurrency: 1,
        ceiling: 1,
        perHost: 1,
        perHostCeiling: 1,
        gapMs: 1000,
        floorMs: 1000,
      });
    }
    const employer = LANES.find((l) => l.name === "employer-sites")!;
    expect(employer.floors?.qualcomm).toEqual({ perHost: 1, gapMs: 2500 });
    for (const platform of ["morganstanley", "ericsson"])
      expect(employer.floors?.[platform]).toEqual({ perHost: 1, gapMs: 1000 });
  });

  it("paces a lane's requests across hosts when maxRequestsPerSecond is set", async () => {
    const started: number[] = [];
    const l = new Lane({ ...def("workday", 2), maxRequestsPerSecond: 20 }, [], tuning, () => {});
    const limiter = l.limiterFor("workday");
    await Promise.all(
      [0, 1, 2].map(() =>
        limiter.run("a.wd1.myworkdayjobs.com", async () => {
          started.push(Date.now());
        }),
      ),
    );
    started.sort((a, b) => a - b);
    expect(started[2]! - started[0]!).toBeGreaterThanOrEqual(80);
  });
});

describe("AIMD", () => {
  const lane = (concurrency: number) => {
    const events: string[] = [];
    return { events, lane: new Lane(def("ashby", concurrency), [], tuning, (m) => events.push(m)) };
  };

  it("halves concurrency and backs the gap off on a 429, once per burst", () => {
    const { lane: l, events } = lane(4);
    l.on429(undefined, 1000);
    l.on429(undefined, 1001);
    l.on429(undefined, 1002);
    expect(l.settings.concurrency).toBe(2);
    expect(l.settings.gapMs).toBe(8000);
    expect(l.r429).toBe(3);
    expect(events).toHaveLength(1);
    l.on429(undefined, 5000);
    expect(l.settings.concurrency).toBe(1);
    expect(l.settings.gapMs).toBe(16000);
    l.on429(undefined, 9000);
    expect(l.settings.concurrency).toBe(1);
  });

  it("walks a 429 gap back down on the clock when no board finishes", () => {
    const { lane: l, events } = lane(1);
    l.on429(undefined, 0);
    l.on429(undefined, 20);
    l.on429(undefined, 40);
    expect(l.settings.gapMs).toBe(32_000);
    // Quiet for less than five requests at the current gap: no change.
    l.tick(100_000);
    expect(l.settings.gapMs).toBe(32_000);
    l.tick(170_000);
    expect(l.settings.gapMs).toBe(20_000);
    // The 25% margin around the last gap that drew a 429 (16 s) holds until it fades.
    l.tick(400_000);
    expect(l.settings.gapMs).toBe(20_000);
    l.tick(tuning.badGapForgetMs + 40);
    expect(l.settings.gapMs).toBe(10_000);
    expect(events.at(-1)).toBe("ashby: quiet 30 min, gap 20000 -> 10000 ms");
    let now = tuning.badGapForgetMs + 40;
    for (let i = 0; i < 20; i++) {
      now += tuning.badGapForgetMs;
      l.tick(now);
    }
    expect(l.settings.gapMs).toBe(0);
  });

  it("starts at a short gap when the host sends Retry-After, and holds the lane for it", () => {
    const { lane: l } = lane(3);
    l.on429(30_000, 1000);
    expect(l.settings.gapMs).toBe(500);
    expect(l.cooldownUntil).toBe(31_000);
  });

  it("recovers: after clean boards concurrency rises to the ceiling and the gap shrinks", () => {
    const { lane: l } = lane(4);
    l.on429(undefined, 1000);
    expect(l.settings.concurrency).toBe(2);
    for (let i = 0; i < 5; i++) l.onClean();
    expect(l.settings.concurrency).toBe(3);
    expect(l.settings.gapMs).toBe(4000);
    for (let i = 0; i < 50; i++) l.onClean();
    expect(l.settings.concurrency).toBe(4);
    expect(l.settings.gapMs).toBe(0);
  });

  it("probes below the configured gap when the lane says how far, and stops at that floor", () => {
    const events: string[] = [];
    const l = new Lane(def("walmart", 1, 700, 250), [], tuning, (m) => events.push(m));
    for (let i = 0; i < 5; i++) l.onClean();
    expect(l.settings.gapMs).toBe(350);
    for (let i = 0; i < 50; i++) l.onClean();
    expect(l.settings.gapMs).toBe(250);
    expect(events.at(-1)).toBe("walmart: 5 clean boards, concurrency 1 -> 1, gap 350 -> 250 ms");
  });

  it("probes the gap on clean requests, without waiting for a whole board to finish", () => {
    const events: string[] = [];
    const d = def("walmart", 1, 700, 250);
    d.settings.perHost = 8;
    d.settings.perHostCeiling = 8;
    const l = new Lane(d, [], tuning, (m) => events.push(m));
    for (let i = 0; i < 150; i++) l.observe(200, undefined, i, "careers.walmart.com");
    expect(l.settings.gapMs).toBe(350);
    for (let i = 0; i < 150; i++) l.observe(200, undefined, 1000 + i, "careers.walmart.com");
    expect(l.settings.gapMs).toBe(250);
    expect(events).toContain("walmart: 150 clean requests, gap 700 -> 350 ms (floor 250)");
  });

  it("keeps the configured gap as the floor when no floor is given", () => {
    const l = new Lane(def("microsoft", 1, 1000), [], tuning, () => {});
    for (let i = 0; i < 50; i++) l.onClean();
    expect(l.settings.gapMs).toBe(1000);
  });

  it("forgets a bad gap after a quiet half hour, so a bad minute does not cost the sweep", () => {
    const events: string[] = [];
    const l = new Lane(def("workday", 1, 250, 100), [], tuning, (m) => events.push(m));
    l.on429(undefined, 1000);
    expect(l.settings.gapMs).toBe(8000);
    for (let i = 0; i < 50; i++) l.onClean();
    expect(l.settings.gapMs).toBe(313); // 1.25 x the 250 ms gap that 429ed, above the 100 ms floor
    for (let i = 0; i < 200; i++) l.onClean(1000 + 31 * 60_000);
    expect(l.settings.gapMs).toBeLessThanOrEqual(157); // the margin decayed with the bad gap
  });

  it("learns the sustainable gap: it does not shrink back into a gap that 429ed", () => {
    const { lane: l } = lane(1);
    l.on429(undefined, 1000); // 0 -> 8000
    l.on429(undefined, 20_000); // 429 at 8000 -> 16000
    for (let i = 0; i < 100; i++) l.onClean();
    expect(l.settings.gapMs).toBe(10_000);
  });
});

describe("adaptive perHost", () => {
  const tune: Tuning = { ...tuning, perHostCleanRequests: 3, perHostHoldMs: 1000 };
  const mk = (perHost = 2, ceiling = 4) => {
    const d = def("ashby", 2);
    d.settings.perHost = perHost;
    d.settings.perHostCeiling = ceiling;
    d.floors = { slow: { perHost: 1 } };
    const events: string[] = [];
    return { events, lane: new Lane(d, [], tune, (m) => events.push(m)) };
  };
  const clean = (l: Lane, n: number, at: number) => {
    for (let i = 0; i < n; i++) l.observe(200, undefined, at);
  };

  it("climbs while clean and stops at the ceiling", () => {
    const { lane: l } = mk();
    clean(l, 3, 1000);
    expect(l.settings.perHost).toBe(3);
    clean(l, 3, 1001);
    expect(l.settings.perHost).toBe(4);
    clean(l, 30, 1002);
    expect(l.settings.perHost).toBe(4);
    expect(l.perHostWhy).toContain("clean requests");
  });

  it("halves on a 429, holds down, then probes below the value that failed", () => {
    const { lane: l } = mk(4, 6);
    l.observe(429, undefined, 5000);
    expect(l.settings.perHost).toBe(2);
    expect(l.perHostWhy).toContain("429");
    clean(l, 10, 5500);
    expect(l.settings.perHost).toBe(2);
    clean(l, 3, 6100);
    expect(l.settings.perHost).toBe(3);
    clean(l, 30, 6200);
    expect(l.settings.perHost).toBe(3);
  });

  it("never drops below 1 and detailConcurrency follows perHost, capped at 8 and by the platform floor", () => {
    const { lane: l } = mk(1, 12);
    l.observe(429, undefined, 100);
    expect(l.settings.perHost).toBe(1);
    expect(l.detailConcurrency("ashby")).toBe(1);
    l.setPerHost(12);
    expect(l.detailConcurrency("ashby")).toBe(8);
    expect(l.detailConcurrency("slow")).toBe(1);
  });

  it("an edit to perHostCeiling is validated and clamps perHost", () => {
    expect(readEdits({ lanes: { ashby: { perHostCeiling: 0 } } }, ["ashby"]).errors).toHaveLength(
      1,
    );
    const { lane: l } = mk(4, 6);
    l.setPerHostCeiling(2);
    expect(l.settings.perHost).toBe(2);
  });

  it("round-trips learned.json, and ignores it when stale", async () => {
    const run = async (now: number, seed?: object) => {
      const lanes = [def("ashby", 1)];
      lanes[0]!.settings.perHostCeiling = 6;
      const s = new Sweep({
        lanes,
        work: new Map([["ashby", [board("ashby", "a")]]]),
        runBoard: async (_src, lane) => {
          lane.observe(429, undefined, now);
          return ok;
        },
        paths: sweepPaths(dir),
        tuning: tune,
        timing: fast,
        now: () => now,
        random: () => 0.5,
      });
      void seed;
      await s.run();
      return s;
    };
    dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const t = Date.now();
    const first = await run(t);
    expect(first.lanes[0]!.learned).toBe(false);
    const saved = JSON.parse(readFileSync(sweepPaths(dir).learned, "utf8"));
    expect(saved.lanes.ashby.perHost).toBe(1);
    expect(saved.lanes.ashby.perHostBad).toBe(2);
    const second = await run(t + 60_000);
    expect(second.lanes[0]!.learned).toBe(true);
    expect(second.status().lanes.ashby!.learned).toBe(true);
    const stale = await run(t + 8 * 24 * 3_600_000);
    expect(stale.lanes[0]!.learned).toBe(false);
  });
});

describe("request hosts", () => {
  const src = (platform: string, key: string, params: Record<string, string> = {}) => ({
    id: `${platform}:${key}`,
    platform,
    key,
    company: key,
    params,
  });
  it("picks the platform's real hosts instead of every allowlisted host", () => {
    expect(requestHosts(src("greenhouse", "a"))).toEqual(["boards-api.greenhouse.io"]);
    expect(requestHosts(src("greenhouse", "a", { region: "eu" }))).toEqual([
      "boards-api.eu.greenhouse.io",
    ]);
    expect(requestHosts(src("lever", "a"))).toEqual(["api.lever.co"]);
    expect(requestHosts(src("lever", "a", { region: "eu" }))).toEqual(["api.eu.lever.co"]);
    expect(requestHosts(src("phenom", "www.jobs-ups.com"))).toEqual(["www.jobs-ups.com"]);
    expect(requestHosts(src("successfactors", "jobs.deere.com"))).toEqual(["jobs.deere.com"]);
    expect(requestHosts(src("radancy", "www.att.jobs"))).toEqual(["www.att.jobs"]);
    expect(requestHosts(src("icims", "careers-acme"))).toEqual(["careers-acme.icims.com"]);
    expect(requestHosts(src("icims", "careers-acme", { jibeHost: "jobs.wakemed.org" }))).toEqual([
      "jobs.wakemed.org",
    ]);
    expect(requestHosts(src("personio", "acme"))).toEqual(["acme.jobs.personio.de"]);
    expect(requestHosts(src("teamtailor", "acme"))).toEqual(["acme.teamtailor.com"]);
    expect(requestHosts(src("workday", "a/x", { wd: "wd1" }))).toEqual(["wd1.myworkdayjobs.com"]);
    expect(requestHosts(src("oraclecloud", "jpmc.fa.oraclecloud.com"))).toEqual([
      "fa.oraclecloud.com",
    ]);
    expect(requestHosts(src("oraclecloud", "enterpriseplatform.dell.com"))).toEqual([
      "enterpriseplatform.dell.com",
    ]);
    expect(requestHosts(src("unknown", "x"))).toEqual([]);
  });
});

describe("refused hosts", () => {
  it("gates a Teamtailor board only by its own per-company host", () => {
    const l = new Lane(
      def("teamtailor", 2),
      [board("teamtailor", "alpha"), board("teamtailor", "beta")],
      tuning,
      () => {},
    );
    const now = Date.now();
    breakerFor(l.limiterFor("teamtailor")).restore(
      {
        "alpha.teamtailor.com": { trips: 1, openUntil: now + 60_000, lastRefusalAt: now },
      },
      now,
    );
    expect(l.take(now)!.source.key).toBe("beta");
    expect(l.take(now)).toBeUndefined();
  });

  it("gates only the Workday pod whose breaker is open", () => {
    const d = { ...def("workday", 4), multiHost: true };
    const wdBoard = (key: string, wd: string): SourceConfig => ({
      ...board("workday", key),
      params: { wd },
    });
    const l = new Lane(d, [wdBoard("a/x", "wd1"), wdBoard("b/y", "wd5")], tuning, () => {});
    const now = Date.now();
    breakerFor(l.limiterFor("workday")).restore(
      {
        "wd1.myworkdayjobs.com": { trips: 1, openUntil: now + 60_000, lastRefusalAt: now },
      },
      now,
    );
    expect(l.take(now)!.source.id).toBe("workday:b/y");
  });

  it("gates a custom Oracle host independently of a pod", () => {
    const custom: SourceConfig = {
      id: "oraclecloud:enterpriseplatform.dell.com",
      platform: "oraclecloud",
      key: "enterpriseplatform.dell.com",
      company: "Dell",
      params: { siteNumber: "1" },
    };
    const pod: SourceConfig = {
      id: "oraclecloud:jpmc.fa.oraclecloud.com",
      platform: "oraclecloud",
      key: "jpmc.fa.oraclecloud.com",
      company: "JPMC",
      params: { siteNumber: "1" },
    };
    const laneDef = { ...def("oracle-icims", 2), platforms: ["oraclecloud"] };
    const l = new Lane(laneDef, [custom, pod], tuning, () => {});
    const now = Date.now();
    breakerFor(l.limiterFor("oraclecloud")).restore(
      {
        "enterpriseplatform.dell.com": {
          trips: 1,
          openUntil: now + 60_000,
          lastRefusalAt: now,
        },
      },
      now,
    );
    expect(l.take(now)!.source.id).toBe("oraclecloud:jpmc.fa.oraclecloud.com");
  });

  const probeLane = () => {
    const l = new Lane(
      def("rippling", 2),
      [board("rippling", "a"), board("rippling", "b")],
      tuning,
      () => {},
    );
    const breaker = breakerFor(l.limiterFor("rippling"));
    const now = Date.now();
    breaker.restore(
      { "api.rippling.com": { trips: 1, openUntil: now - 1, lastRefusalAt: now } },
      now,
    );
    return { l, breaker, now };
  };

  it("a probe whose first request succeeds releases other boards while it is still in flight", () => {
    const { l, breaker, now } = probeLane();
    const probe = l.take(now)!;
    expect(probe.source.key).toBe("a");
    l.inFlight.set(probe.source.id, now);
    expect(l.take(now)).toBeUndefined();
    breaker.admit("api.rippling.com", "https://api.rippling.com/x");
    breaker.report("api.rippling.com", 200);
    expect(l.take(now)!.source.key).toBe("b");
  });

  it("a probe that fails before contacting the host keeps other boards held until it finishes", () => {
    const { l, breaker, now } = probeLane();
    const probe = l.take(now)!;
    l.inFlight.set(probe.source.id, now);
    breaker.admit("api.rippling.com", "https://api.rippling.com/x");
    breaker.report("api.rippling.com", 0);
    expect(breaker.state("api.rippling.com")).toMatchObject({ probing: false, tripped: true });
    expect(l.take(now)).toBeUndefined();
    l.boardFinished(probe.source);
    l.inFlight.delete(probe.source.id);
    expect(l.take(now)!.source.key).toBe("b");
  });

  it("a board that finishes without touching the tripped host does not serialize others", () => {
    const l = new Lane(
      def("phenom", 4),
      [board("phenom", "careers.rtx.com"), board("phenom", "careers.usbank.com")],
      tuning,
      () => {},
    );
    const breaker = breakerFor(l.limiterFor("phenom"));
    const now = Date.now();
    breaker.restore(
      {
        "www.jobs-ups.com": { trips: 1, openUntil: now - 1, lastRefusalAt: now },
      },
      now,
    );
    const first = l.take(now)!;
    expect(first.source.key).toBe("careers.rtx.com");
    l.inFlight.set(first.source.id, now);
    expect(l.take(now)?.source.key).toBe("careers.usbank.com");
    l.boardFinished(first.source);
    l.inFlight.delete(first.source.id);
  });
});

describe("pods", () => {
  const wd = (key: string, pod: string): SourceConfig => ({
    id: `workday:${key}`,
    platform: "workday",
    key,
    company: key,
    params: { wd: pod },
  });
  const podLane = (boards: SourceConfig[], perHost = 1) => {
    const d = def("workday", 4);
    d.platforms = ["workday"];
    d.multiHost = true;
    d.settings.perHost = perHost;
    return new Lane(d, boards, { ...tuning, perHostCleanRequests: 3 }, () => {});
  };

  it("keys tenants of one pod together and leaves other hosts alone", () => {
    expect(podKey("lennar.wd1.myworkdayjobs.com")).toBe("wd1.myworkdayjobs.com");
    expect(podKey("jll.wd1.myworkdayjobs.com")).toBe("wd1.myworkdayjobs.com");
    expect(podKey("x.wd501.myworkdayjobs.com")).toBe("wd501.myworkdayjobs.com");
    expect(podKey("eeho.fa.us2.oraclecloud.com")).toBe("fa.us2.oraclecloud.com");
    expect(podKey("jpmc.fa.oraclecloud.com")).toBe("fa.oraclecloud.com");
    expect(podKey("boards.greenhouse.io")).toBe("boards.greenhouse.io");
    expect(boardGroup(wd("jll/x", "wd1"))).toBe("wd1.myworkdayjobs.com");
  });

  it("the limiter shares one queue per pod", async () => {
    const limiter = createHostLimiter({ perHostConcurrency: 1, hostKey: podKey });
    let running = 0;
    let peak = 0;
    const task = async () => {
      peak = Math.max(peak, ++running);
      await sleep(5);
      running--;
    };
    await Promise.all(
      ["a.wd1.myworkdayjobs.com", "b.wd1.myworkdayjobs.com", "c.wd1.myworkdayjobs.com"].map((h) =>
        limiter.run(h, task),
      ),
    );
    expect(peak).toBe(1);
  });

  it("skips boards of a full pod and takes one from another pod", () => {
    const l = podLane([wd("a/x", "wd1"), wd("b/x", "wd1"), wd("c/x", "wd5")]);
    const first = l.take(0)!;
    l.inFlight.set(first.source.id, 0);
    const second = l.take(0)!;
    expect(first.source.key).toBe("a/x");
    expect(second.source.key).toBe("c/x");
    l.inFlight.set(second.source.id, 0);
    expect(l.take(0)).toBeUndefined();
    l.inFlight.delete(first.source.id);
    expect(l.take(0)!.source.key).toBe("b/x");
  });

  it("spreads boards over pods: a board whose pod is idle starts before another on a busy pod", () => {
    const l = podLane([], 6);
    const at = (wd: string, key: string): SourceConfig => ({
      ...board("workday", key),
      params: { wd },
    });
    l.pending.push(at("wd1", "a/1"), at("wd1", "a/2"), at("wd2", "b/1"));
    const first = l.take(0)!;
    l.inFlight.set(first.source.id, 0); // `take` already recorded its pod
    const second = l.take(0)!;
    expect(second.source.id).toBe("workday:b/1");
  });

  it("a 429 on one pod halves that pod only, and the status lists it", () => {
    const l = podLane([], 4);
    l.observe(429, undefined, 1000, "jll.wd1.myworkdayjobs.com");
    const pods = l.pods();
    expect(pods["wd1.myworkdayjobs.com"]).toMatchObject({ perHost: 2, r429: 1 });
    expect(l.settings.perHost).toBe(4);
    for (let i = 0; i < 3; i++) l.observe(200, undefined, 2000, "x.wd1.myworkdayjobs.com");
    expect(l.pods()["wd1.myworkdayjobs.com"]!.perHost).toBe(3);
  });
});

describe("per-host 429", () => {
  const multi = (concurrency: number): LaneDef => ({
    ...def("workday", concurrency),
    multiHost: true,
  });
  const mk = (d: LaneDef) => {
    const events: string[] = [];
    const lane = new Lane(d, [], tuning, (m) => events.push(m));
    return { events, lane };
  };
  const A = "dollartree.wd5.myworkdayjobs.com";
  const B = "acme.wd1.myworkdayjobs.com";

  it("slows only the host that said 429, and names it", () => {
    const { lane, events } = mk(multi(6));
    lane.on429(undefined, 1000, A);
    expect(lane.settings.concurrency).toBe(6);
    expect(lane.settings.gapMs).toBe(0);
    expect(lane.hostSlowdown()).toEqual({ slowed: 1, worstGapMs: 2000 });
    expect(events).toEqual([`workday: wd5.myworkdayjobs.com 429, host gap 0 -> 2000 ms`]);
    lane.on429(undefined, 20_000, A);
    expect(lane.hostSlowdown().worstGapMs).toBe(4000);
  });

  it("honors Retry-After for the host gap, without holding the lane", () => {
    const { lane } = mk(multi(6));
    lane.on429(30_000, 1000, A);
    expect(lane.hostSlowdown().worstGapMs).toBe(30_000);
    expect(lane.cooldownUntil).toBe(0);
  });

  it("slows the lane's start gap, not its parallelism, when several hosts say 429", () => {
    const { lane, events } = mk(multi(6));
    lane.on429(undefined, 1000, A);
    lane.on429(undefined, 100_000, B); // A's 429 is too old
    expect(lane.settings.gapMs).toBe(0);
    lane.on429(undefined, 110_000, A);
    expect(lane.settings.gapMs).toBe(500); // retryAfterGapMs
    expect(lane.settings.concurrency).toBe(6);
    expect(events.at(-1)).toBe("workday: 429 on 2+ hosts, gap 0 -> 500 ms");
  });

  it("decays a host gap after clean requests", () => {
    const { lane } = mk(multi(6));
    lane.on429(undefined, 1000, A);
    for (let i = 0; i < 10; i++) lane.observe(200, undefined, 2000, A);
    expect(lane.hostSlowdown().worstGapMs).toBe(1000);
    for (let i = 0; i < 30; i++) lane.observe(200, undefined, 3000, A);
    expect(lane.hostSlowdown()).toEqual({ slowed: 0, worstGapMs: 0 });
  });

  it("caps one host's gap at 30 s, not the lane's 2 minutes", () => {
    const { lane } = mk(multi(6));
    lane.on429(undefined, 1000, A);
    lane.on429(undefined, 20_000, A);
    lane.on429(undefined, 40_000, A);
    lane.on429(undefined, 60_000, A);
    lane.on429(undefined, 80_000, A);
    expect(lane.hostSlowdown().worstGapMs).toBe(30_000);
  });

  it("walks a quiet host's gap back down on the clock, not on clean requests", () => {
    const { lane, events } = mk(multi(6));
    lane.on429(undefined, 1000, A);
    expect(lane.hostSlowdown().worstGapMs).toBe(2000);
    lane.tick(1000 + 60_000);
    expect(lane.hostSlowdown().worstGapMs).toBe(2000);
    lane.tick(1000 + 150_000);
    expect(lane.hostSlowdown().worstGapMs).toBe(1000);
    expect(events.at(-1)).toBe("workday: wd5.myworkdayjobs.com quiet, host gap 2000 -> 1000 ms");
    lane.tick(1000 + 300_000);
    expect(lane.hostSlowdown().worstGapMs).toBe(500);
    lane.tick(1000 + 700_000);
    lane.tick(1000 + 1_100_000);
    expect(lane.hostSlowdown()).toEqual({ slowed: 0, worstGapMs: 0 });
  });

  it("keeps the lane's concurrency and perHost when most pods are healthy", () => {
    const { lane, events } = mk(multi(20));
    // Six pods busy; only two of them complain. `take` is what records a board's pod (Workday: params.wd).
    for (let i = 0; i < 6; i++)
      lane.pending.push({
        ...board("workday", `tenant${i}/Site`),
        params: { wd: `wd${i}` },
      });
    for (let i = 0; i < 6; i++) {
      const taken = lane.take(0)!;
      lane.inFlight.set(taken.source.id, 1000);
    }
    lane.on429(undefined, 1000, "tenant0.wd0.myworkdayjobs.com");
    lane.on429(undefined, 2000, "tenant1.wd1.myworkdayjobs.com");
    expect(lane.settings.concurrency).toBe(20);
    expect(lane.settings.perHost).toBe(2);
    expect(events.some((e) => e.includes("429 on several hosts"))).toBe(false);
    // The complaining pods themselves are still slowed, and by their own numbers.
    expect(lane.pods()["wd0.myworkdayjobs.com"]!.gapMs).toBe(2000);
  });

  it("a single-host lane keeps the lane-wide behavior", () => {
    const { lane } = mk(def("greenhouse", 4));
    lane.observe(429, undefined, 1000, "boards-api.greenhouse.io");
    expect(lane.settings.concurrency).toBe(2);
    expect(lane.settings.gapMs).toBe(8000);
    expect(lane.hostSlowdown().slowed).toBe(0);
  });
});

describe("learned limits", () => {
  it("restores a faster gap than the configured start, and caps a slower one", () => {
    const mk = () => {
      const events: string[] = [];
      const lane = new Lane(def("walmart", 1, 700, 250), [], tuning, (m) => events.push(m));
      return { events, lane };
    };
    const fast = mk().lane;
    fast.applyLearned(
      { at: 0, perHost: 2, gapMs: 250, last429At: null, perHostBad: null, hosts: {} },
      1000,
    );
    expect(fast.settings.gapMs).toBe(250);
    const slow = mk().lane;
    slow.applyLearned(
      {
        at: 0,
        perHost: 2,
        gapMs: 4000,
        last429At: null,
        perHostBad: null,
        badGap: 4000,
        hosts: {},
      },
      1000,
    );
    // A poisoned gap of 4 s starts at the 2x cap (1.4 s) and its bad-gap guard is forgotten (above the cap).
    expect(slow.settings.gapMs).toBe(1400);
    slow.observe(200, undefined, 1000);
    expect(slow.snapshot(2000)?.badGap).toBe(0);
  });

  it("keeps a learned gap on a lane that starts at gap 0", () => {
    const lane = new Lane(def("ashby", 4), [], tuning, () => {});
    lane.applyLearned(
      {
        at: 0,
        perHost: 2,
        gapMs: 8000,
        last429At: null,
        perHostBad: null,
        badGap: 8000,
        hosts: {},
      },
      1000,
    );
    expect(lane.settings.gapMs).toBe(8000);
    lane.observe(200, undefined, 1000);
    expect(lane.snapshot(2000)?.badGap).toBe(8000);
  });

  it("ignores the poisoned multi-host gap left by a 429 storm (2026-12-24)", () => {
    const lane = new Lane({ ...def("workday", 6, 250), multiHost: true }, [], tuning, () => {});
    // What a burst of IP-wide 429s left behind: 30 s per request on every pod for a day.
    lane.applyLearned(
      {
        at: 0,
        perHost: 4,
        gapMs: 120_000,
        last429At: null,
        perHostBad: null,
        badGap: 60_000,
        hosts: {},
      },
      1000,
    );
    expect(lane.settings.gapMs).toBe(500);
    lane.observe(200, undefined, 1000);
    expect(lane.snapshot(2000)?.badGap).toBe(0);
  });
});

describe("409 busy", () => {
  const busy = () =>
    Object.assign(new Error("Conflict"), { response: { status: 409, headers: new Headers() } });
  const busyTuning: Tuning = {
    ...tuning,
    busyBaseMs: 10,
    busyCapMs: 40,
    busyMaxMs: 400,
    maxAttempts: 2,
  };

  it("retries past maxAttempts and logs once", async () => {
    let calls = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        if (++calls <= 5) throw busy();
        return ok;
      },
      { tuning: busyTuning },
    );
    await t.sweep.run();
    expect(calls).toBe(6);
    expect(t.lane("a").done).toBe(1);
    expect(t.lane("a").stuck).toBe(0);
    const log = readFileSync(t.paths.events, "utf8");
    expect(log.match(/held by another run, will retry until it ages out/g)).toHaveLength(1);
    expect(log).not.toMatch(/deferred/);
  });

  it("marks the board stuck once it has been held past the limit", async () => {
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        throw busy();
      },
      { tuning: { ...busyTuning, busyMaxMs: 120 } },
    );
    await t.sweep.run();
    expect(t.lane("a").stuck).toBe(1);
    expect(readFileSync(t.paths.events, "utf8")).toMatch(/stuck \(held by another run for over/);
  });

  it("backs off from 2 min to a 15 min cap, jittered", () => {
    const l = new Lane(def("a", 1), [], TUNING, () => {});
    const mid = () => 0.5;
    expect([1, 2, 3, 4, 5, 9].map((n) => l.busyDelay(n, mid) / 60_000)).toEqual([
      2, 4, 8, 15, 15, 15,
    ]);
    expect(l.busyDelay(1, () => 0)).toBe(90_000);
  });
});

describe("refill", () => {
  const work = (lanes: Record<string, string[]>): Refill => ({
    work: new Map(Object.entries(lanes).map(([l, keys]) => [l, keys.map((k) => board(l, k))])),
  });

  it("tops up an idle lane while a slow lane runs, without queueing a board twice", async () => {
    let releaseSlow: () => void = () => {};
    const ran: string[] = [];
    let refills = 0;
    const t = setup(
      [def("fast", 2), def("slow", 1)],
      { fast: ["a"], slow: ["big"] },
      async (source) => {
        ran.push(source.id);
        if (source.key === "big") await new Promise<void>((r) => (releaseSlow = r));
        return ok;
      },
      {
        refill: async () => {
          refills++;
          // The slow board is still due (it is running); the fast lane gets new boards twice.
          if (refills === 1) return work({ fast: ["b"], slow: ["big"] });
          if (refills === 2) return work({ fast: ["c"], slow: ["big"] });
          return work({ fast: [], slow: [] });
        },
      },
    );
    const done = t.sweep.run();
    await until(() => ran.includes("fast:c"));
    expect(ran.filter((id) => id === "slow:big")).toHaveLength(1);
    expect(ran.filter((id) => id === "fast:a")).toHaveLength(1);
    releaseSlow();
    expect(await done).toBe("finished");
    expect(ran.sort()).toEqual(["fast:a", "fast:b", "fast:c", "slow:big"]);
    expect(t.lane("fast").due).toBe(3);
    expect(t.lane("fast").done).toBe(3);
    expect(readFileSync(t.paths.events, "utf8")).toMatch(/refill: 1 board came due \(fast 1\)/);
  });

  it("ends only after a refill made once every lane went idle finds nothing", async () => {
    let refills = 0;
    let runs = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        runs++;
        return ok;
      },
      {
        refill: async () => {
          refills++;
          return work({ a: refills === 1 ? ["y"] : [] });
        },
      },
    );
    expect(await t.sweep.run()).toBe("finished");
    expect(runs).toBe(2);
    expect(refills).toBe(2);
  });

  it("does not run a board again when a stale refill still lists it as due", async () => {
    let runs = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        runs++;
        return ok;
      },
      { refill: async () => work({ a: ["x"] }) },
    );
    expect(await t.sweep.run()).toBe("finished");
    expect(runs).toBe(1);
  });

  it("leaves out parked boards until their time is up", () => {
    const l = new Lane(def("a", 1), [], tuning, () => {});
    l.park("a:x", 1000);
    expect(l.add([board("a", "x"), board("a", "y")], 500, new Set())).toBe(1);
    expect(l.add([board("a", "x")], 1000, new Set(["a:x"]))).toBe(1);
    expect(l.pending.map((s) => s.id)).toEqual(["a:x", "a:y"]);
    expect(l.due).toBe(2);
  });

  it("does not queue a board that failed for good again", async () => {
    let runs = 0;
    let refills = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        runs++;
        return {
          outcome: outcome({ listingComplete: false, boardNotFound: true }),
          cost: { rows: 0, r2Puts: 0 },
        };
      },
      {
        refill: async () => {
          refills++;
          return work({ a: ["x"] });
        },
      },
    );
    expect(await t.sweep.run()).toBe("finished");
    expect(runs).toBe(1);
    expect(refills).toBe(1);
    expect(t.lane("a").failedPermanent).toBe(1);
  });

  it("ends when the refill made after going idle fails, and retries one that fails mid-run", async () => {
    let releaseSlow: () => void = () => {};
    let refills = 0;
    const t = setup(
      [def("fast", 1), def("slow", 1)],
      { fast: [], slow: ["big"] },
      async (source) => {
        if (source.key === "big") await new Promise<void>((r) => (releaseSlow = r));
        return ok;
      },
      {
        refill: async () => {
          refills++;
          throw new Error("network down");
        },
      },
    );
    const done = t.sweep.run();
    await until(() => refills >= 2);
    releaseSlow();
    expect(await done).toBe("finished");
    expect(readFileSync(t.paths.events, "utf8")).toMatch(
      /refill failed, trying again in .*network down/,
    );
  });

  it("does not refill while stopping", async () => {
    let refills = 0;
    let release: () => void = () => {};
    const t = setup(
      [def("a", 1), def("b", 1)],
      { a: ["x"], b: [] },
      async (source) => {
        if (source.key === "x") await new Promise<void>((r) => (release = r));
        return ok;
      },
      {
        refill: async () => {
          refills++;
          return work({ b: ["late"] });
        },
      },
    );
    const done = t.sweep.run();
    await until(() => refills >= 1);
    t.sweep.stop();
    const before = refills;
    release();
    expect(await done).toBe("stopped");
    expect(refills).toBe(before);
  });
});

describe("sweep", () => {
  it("defers a retryable failure with backoff without blocking the lane", async () => {
    const order: string[] = [];
    let failed = false;
    const t = setup([def("a", 1)], { a: ["x", "y", "z"] }, async (source) => {
      order.push(source.key);
      if (source.key === "x" && !failed) {
        failed = true;
        throw Object.assign(new Error("Database busy"), {
          response: { status: 503, headers: new Headers() },
        });
      }
      return ok;
    });
    expect(await t.sweep.run()).toBe("finished");
    expect(order).toEqual(["x", "y", "z", "x"]);
    expect(t.lane("a").done).toBe(3);
    expect(readFileSync(t.paths.events, "utf8")).toMatch(/a: x deferred .*HTTP 503/);
  });

  it("continues a board that hit its time budget with progress past maxAttempts without spending attempts", async () => {
    let calls = 0;
    const t = setup([def("a", 1)], { a: ["x"] }, async () => {
      calls++;
      if (calls < 6)
        return {
          outcome: outcome({
            listingComplete: false,
            detailsComplete: false,
            stoppedByBudget: true,
            progressed: true,
          }),
          cost: { rows: 1, r2Puts: 0 },
        };
      return ok;
    });
    expect(await t.sweep.run()).toBe("finished");
    expect(calls).toBe(6);
    expect(t.lane("a").done).toBe(1);
    expect(t.lane("a").stuck).toBe(0);
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          detailsComplete: false,
          stoppedByBudget: true,
          progressed: true,
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "board time budget", continuous: true });
  });

  it("does not continue a budget stop without progress or hide listing and retry issues", () => {
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          detailsComplete: false,
          stoppedByBudget: true,
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "incomplete run" });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          detailsComplete: false,
          stoppedByBudget: true,
          progressed: false,
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "incomplete run" });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          detailsComplete: false,
          stoppedByBudget: true,
          progressed: true,
          issues: [{ code: "pagination", message: "listed 9 distinct postings of 10" }],
        }),
      ),
    ).toEqual({
      kind: "retryable",
      reason: "listed 9 distinct postings of 10",
    });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          detailsComplete: false,
          stoppedByBudget: true,
          progressed: true,
          issues: [
            {
              code: "detail",
              message: "HTTP 429",
              retryable: true,
              retryAfterMs: 5000,
            },
          ],
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "HTTP 429", retryAfterMs: 5000 });
  });

  it("continues a progressing board without spending attempts until it completes", async () => {
    let calls = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        calls++;
        return {
          outcome:
            calls < 6
              ? outcome({
                  listingComplete: false,
                  detailsComplete: false,
                  stoppedByBudget: true,
                  progressed: true,
                })
              : outcome(),
          cost: { rows: 1, r2Puts: 0 },
        };
      },
      { tuning: { ...tuning, maxAttempts: 2, deferBaseMs: 5, deferCapMs: 10 } },
    );
    expect(await t.sweep.run()).toBe("finished");
    expect(calls).toBe(6);
    expect(t.lane("a").stuck).toBe(0);
    expect(t.lane("a").done).toBe(1);
  });

  it("a long board past the first stops holding a lane slot, up to twice the concurrency", async () => {
    let now = 1_000_000;
    const timing: Timing = { ...fast, sleptAfterMs: 2 * LONG_BOARD_MS };
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const t = setup(
      [def("a", 2)],
      { a: ["l1", "l2", "s1", "s2", "s3"] },
      async (source) => {
        started.push(source.key);
        if (!source.key.startsWith("l")) return ok;
        return new Promise<typeof ok>((resolve) => release.set(source.key, () => resolve(ok)));
      },
      { now: () => now, timing },
    );
    const run = t.sweep.run();
    await until(() => started.length === 2);
    await sleep(20);
    // Both slots are held by boards that are still young: nothing else starts.
    expect(started).toEqual(["l1", "l2"]);
    now += LONG_BOARD_MS;
    // Both are long now: the first keeps its slot, the second frees one, so the small boards flow through it.
    await until(() => started.length === 5);
    expect(t.lane("a").inFlight.size).toBe(2);
    for (const done of release.values()) done();
    expect(await run).toBe("finished");
  });

  it("never runs more than twice a lane's concurrency, however many boards are long", async () => {
    let now = 1_000_000;
    const timing: Timing = { ...fast, sleptAfterMs: 4 * LONG_BOARD_MS };
    const release: (() => void)[] = [];
    const t = setup(
      [def("a", 2)],
      { a: ["l1", "l2", "l3", "l4", "l5"] },
      async () => new Promise<typeof ok>((resolve) => release.push(() => resolve(ok))),
      { now: () => now, timing },
    );
    const run = t.sweep.run();
    await until(() => release.length === 2);
    now += LONG_BOARD_MS;
    // Two long boards hold one slot: a third starts.
    await until(() => release.length === 3);
    now += LONG_BOARD_MS;
    // Three long boards still hold one slot: a fourth starts, and the lane is at twice its concurrency.
    await until(() => release.length === 4);
    now += LONG_BOARD_MS;
    await sleep(30);
    expect(release).toHaveLength(4);
    expect(t.lane("a").inFlight.size).toBe(4);
    for (const done of release.splice(0)) done();
    await until(() => release.length === 1);
    release[0]!();
    expect(await run).toBe("finished");
  });

  it("spends attempts on budget stops without progress", async () => {
    let calls = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        calls++;
        return {
          outcome: outcome({
            listingComplete: false,
            detailsComplete: false,
            stoppedByBudget: true,
          }),
          cost: { rows: 1, r2Puts: 0 },
        };
      },
      { tuning: { ...tuning, maxAttempts: 2, deferBaseMs: 5, deferCapMs: 10 } },
    );
    expect(await t.sweep.run()).toBe("finished");
    expect(calls).toBe(2);
    expect(t.lane("a").stuck).toBe(1);
  });

  it("marks a board stuck after the maximum attempts, with the reason", async () => {
    let calls = 0;
    const t = setup([def("a", 1)], { a: ["x"] }, async () => {
      calls++;
      throw new TypeError("fetch failed");
    });
    await t.sweep.run();
    expect(calls).toBe(4);
    expect(t.lane("a").stuck).toBe(1);
    expect(t.lane("a").errors[0]).toMatch(/x: fetch failed/);
  });

  it("still marks a board stuck after 4 genuine retryable failures while awake", async () => {
    let calls = 0;
    const t = setup([def("a", 1)], { a: ["x"] }, async () => {
      calls++;
      throw Object.assign(new Error("Database busy"), {
        response: { status: 503, headers: new Headers() },
      });
    });
    await t.sweep.run();
    expect(calls).toBe(4);
    expect(t.lane("a").stuck).toBe(1);
    expect(t.lane("a").failedPermanent).toBe(0);
  });

  it("a tick gap marks in-flight boards interrupted and holds new starts", async () => {
    let now = 1_000_000;
    let rejectX: (error: Error) => void = () => {};
    const started: string[] = [];
    const timing: Timing = {
      ...fast,
      sleptAfterMs: 1000,
      wakeSettleMs: 500,
    };
    const t = setup(
      [def("a", 1)],
      { a: ["x", "y"] },
      async (source) => {
        started.push(source.key);
        if (source.key === "x" && started.filter((k) => k === "x").length === 1)
          return new Promise<typeof ok>((_, reject) => {
            rejectX = reject;
          });
        return ok;
      },
      { now: () => now, timing },
    );
    const run = t.sweep.run();
    await until(() => started.includes("x"));
    now += 60_000;
    await until(() => t.sweep.events.some((e) => e.includes("process was suspended")));
    expect(t.sweep.status().global.startsPausedUntil).toBe(new Date(now + 500).toISOString());
    now += 100;
    await sleep(30);
    expect(started).toEqual(["x"]);
    expect(t.lane("a").pending.map((s) => s.key)).toEqual(["y"]);
    rejectX(
      Object.assign(new Error("Database busy"), {
        response: { status: 503, headers: new Headers() },
      }),
    );
    await until(() => t.lane("a").deferred.length === 1);
    expect(t.lane("a").deferred[0]!.attempts).toBe(0);
    expect(t.lane("a").stuck).toBe(0);
    expect(t.lane("a").failedPermanent).toBe(0);
    expect(readFileSync(t.paths.events, "utf8")).toMatch(
      /a: x interrupted by sleep, retrying \(HTTP 503\)/,
    );
    now += 1000;
    expect(await run).toBe("finished");
    expect(t.lane("a").done).toBe(2);
  });

  it("a retryable failure while the sweep is paused does not spend an attempt", async () => {
    let calls = 0;
    let reject: (error: Error) => void = () => {};
    const t = setup([def("a", 1)], { a: ["x"] }, async () => {
      calls++;
      if (calls === 1)
        return new Promise<typeof ok>((_, rejectFn) => {
          reject = rejectFn;
        });
      return ok;
    });
    const run = t.sweep.run();
    await until(() => calls === 1);
    t.control({ global: { paused: true } });
    await until(() => t.sweep.events.some((e) => e.includes("global.paused false -> true")));
    reject(
      Object.assign(new Error("Database busy"), {
        response: { status: 503, headers: new Headers() },
      }),
    );
    await until(() => t.lane("a").deferred.length === 1);
    expect(t.lane("a").deferred[0]!.attempts).toBe(0);
    expect(t.lane("a").stuck).toBe(0);
    await sleep(30);
    expect(calls).toBe(1);
    t.control({ global: { paused: false } });
    expect(await run).toBe("finished");
    expect(calls).toBe(2);
    expect(t.lane("a").done).toBe(1);
  });

  it("retries a lapsed run 409 as an ordinary retry, not another run's hold", async () => {
    let calls = 0;
    const t = setup([def("a", 1)], { a: ["x"] }, async () => {
      calls++;
      if (calls === 1)
        return {
          outcome: outcome({
            listingComplete: false,
            issues: [
              {
                code: "http",
                message: "Upload failed: Run is not running",
                status: 409,
                retryable: true,
              },
            ],
          }),
          cost: { rows: 0, r2Puts: 0 },
        };
      return ok;
    });
    await t.sweep.run();
    expect(calls).toBe(2);
    expect(t.lane("a").done).toBe(1);
    expect(t.lane("a").stuck).toBe(0);
    const events = readFileSync(t.paths.events, "utf8");
    expect(events).toMatch(/a: x deferred .*run lapsed/);
    expect(events).not.toMatch(/held by another run/);
  });

  it("marks a board stuck after maxAttempts lapsed-run 409s", async () => {
    let calls = 0;
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        calls++;
        return {
          outcome: outcome({
            listingComplete: false,
            issues: [
              {
                code: "http",
                message: "Upload failed: Run is not running",
                status: 409,
                retryable: true,
              },
            ],
          }),
          cost: { rows: 0, r2Puts: 0 },
        };
      },
      { tuning: { ...tuning, deferBaseMs: 1, deferCapMs: 1 } },
    );
    await t.sweep.run();
    expect(calls).toBe(4);
    expect(t.lane("a").stuck).toBe(1);
    expect(readFileSync(t.paths.events, "utf8")).not.toMatch(/held by another run/);
  });

  it("treats a board finishing after a gap before the first tick as interrupted", async () => {
    let now = 1_000_000;
    let rejectX: (error: Error) => void = () => {};
    const started: string[] = [];
    const timing: Timing = { ...fast, tickMs: 50, sleptAfterMs: 1000, wakeSettleMs: 500 };
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async (source) => {
        started.push(source.key);
        if (started.filter((k) => k === "x").length === 1)
          return new Promise<typeof ok>((_, reject) => {
            rejectX = reject;
          });
        return ok;
      },
      { now: () => now, timing },
    );
    const run = t.sweep.run();
    expect(started).toEqual(["x"]);
    now += 60_000;
    rejectX(
      Object.assign(new Error("Database busy"), {
        response: { status: 503, headers: new Headers() },
      }),
    );
    await until(() => t.lane("a").deferred.length === 1);
    expect(t.sweep.events.some((e) => e.includes("process was suspended"))).toBe(true);
    expect(t.lane("a").deferred[0]!.attempts).toBe(0);
    expect(t.lane("a").stuck).toBe(0);
    expect(t.sweep.status().global.startsPausedUntil).toBe(new Date(now + 500).toISOString());
    now += 1000;
    expect(await run).toBe("finished");
    expect(t.lane("a").done).toBe(1);
  });

  it("ignores stale post-wake latency but still honours a 503 during the settle", async () => {
    let now = 1_000_000;
    let release: (value: typeof ok) => void = () => {};
    const timing: Timing = { ...fast, sleptAfterMs: 1000, wakeSettleMs: 5000 };
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () =>
        new Promise<typeof ok>((resolve) => {
          release = resolve;
        }),
      { now: () => now, timing },
    );
    const run = t.sweep.run();
    await until(() => t.lane("a").inFlight.size === 1);
    now += 60_000;
    await until(() => t.sweep.events.some((e) => e.includes("process was suspended")));
    const before = t.sweep.status().global.capacity;
    t.sweep.observeApi(200, 3_600_000, undefined, 1_000_000);
    const afterStale = t.sweep.status();
    expect(afterStale.global.capacity).toBe(before);
    expect(afterStale.global.ingestLatencyMs).toBe(0);
    expect(t.sweep.events.some((e) => e.includes("ingest pressure"))).toBe(false);
    t.sweep.observeApi(503, 20, 8000);
    const afterHot = t.sweep.status();
    expect(afterHot.global.capacity).toBe(Math.max(2, Math.floor(before / 2)));
    expect(t.sweep.events.some((e) => e.includes("ingest pressure (HTTP 503)"))).toBe(true);
    expect(afterHot.global.startsPausedUntil).toBe(new Date(now + 8000).toISOString());
    release(ok);
    expect(await run).toBe("finished");
  });

  it("retryInterrupted honours Retry-After", async () => {
    let now = 1_000_000;
    let calls = 0;
    let reject: (error: Error) => void = () => {};
    const timing: Timing = { ...fast, sleptAfterMs: 1000, wakeSettleMs: 100 };
    const t = setup(
      [def("a", 1)],
      { a: ["x"] },
      async () => {
        calls++;
        if (calls === 1)
          return new Promise<typeof ok>((_, rejectFn) => {
            reject = rejectFn;
          });
        return ok;
      },
      { now: () => now, timing },
    );
    const run = t.sweep.run();
    expect(calls).toBe(1);
    now += 60_000;
    reject(
      Object.assign(new Error("Database busy"), {
        response: { status: 503, headers: new Headers({ "retry-after": "7" }) },
      }),
    );
    await until(() => t.lane("a").deferred.length === 1);
    const deferred = t.lane("a").deferred[0]!;
    expect(deferred.attempts).toBe(0);
    expect(deferred.notBefore).toBe(now + 7000);
    now = deferred.notBefore + 1;
    await until(
      () => t.sweep.events.filter((e) => e.includes("process was suspended")).length >= 2,
    );
    now += 101;
    expect(await run).toBe("finished");
    expect(t.lane("a").done).toBe(1);
  });

  it("a refused verdict defers without spending an attempt", async () => {
    let now = 1_000_000;
    let calls = 0;
    const t = setup(
      [def("rippling", 1)],
      { rippling: ["x"] },
      async () => {
        calls++;
        return calls === 1 ? refusedOutcome(20_000) : ok;
      },
      { now: () => now },
    );
    const run = t.sweep.run();
    await until(() => t.lane("rippling").deferred.length === 1);
    const l = t.lane("rippling");
    expect(l.deferred[0]!.attempts).toBe(0);
    expect(l.stuck).toBe(0);
    expect(l.failedPermanent).toBe(0);
    expect(l.refused).toBe(0);
    now += 20_001;
    expect(await run).toBe("finished");
    expect(calls).toBe(2);
    expect(l.done).toBe(1);
  });

  it("a long refusal skips the board for the pass and counts it refused", async () => {
    const t = setup([def("rippling", 1)], { rippling: ["x"] }, async () =>
      refusedOutcome(30 * 60_000),
    );
    await t.sweep.run();
    const l = t.lane("rippling");
    expect(l.refused).toBe(1);
    expect(l.due).toBe(1);
    expect(l.failedPermanent).toBe(0);
    expect(l.stuck).toBe(0);
    expect(l.done).toBe(0);
    expect(t.sweep.status().lanes.rippling!.refused).toBe(1);
    expect(formatStatus(t.sweep.status(), [])).toMatch(/refd/);
    expect(readFileSync(t.paths.events, "utf8")).toMatch(
      /rippling: x skipped this pass: api\.rippling\.com refusing for 30 min/,
    );
    const pass = JSON.parse(readFileSync(t.paths.passes, "utf8").trim().split("\n").at(-1)!);
    expect(pass).toMatchObject({ due: 1, refused: 1 });
  });

  it("restores learned breakers for a Workday pod and a single-host platform", async () => {
    let calls = 0;
    const wd: SourceConfig = {
      id: "workday:a/x",
      platform: "workday",
      key: "a/x",
      company: "A",
      params: { wd: "wd1" },
    };
    dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const paths = sweepPaths(dir);
    const sweep = new Sweep({
      lanes: [def("workday", 1), def("rippling", 1)],
      work: new Map([
        ["workday", [wd]],
        ["rippling", [board("rippling", "x")]],
      ]),
      runBoard: async () => {
        calls++;
        return ok;
      },
      paths,
      tuning,
      timing: fast,
      random: () => 0.5,
    });
    const now = Date.now();
    writeFileSync(
      paths.learned,
      JSON.stringify({
        savedAt: now,
        lanes: "invalid",
        breakers: {
          workday: {
            "wd1.myworkdayjobs.com": {
              trips: 1,
              openUntil: now + 200,
              lastRefusalAt: now,
            },
          },
          rippling: {
            "api.rippling.com": { trips: 1, openUntil: now + 200, lastRefusalAt: now },
          },
        },
      }),
    );
    const run = sweep.run();
    await sleep(40);
    expect(calls).toBe(0);
    expect(sweep.status().lanes.workday!.state).toBe("waiting");
    expect(sweep.status().lanes.rippling!.state).toBe("waiting");
    expect(await run).toBe("finished");
    expect(calls).toBe(2);
  });

  it("drops a board whose restored breaker is held beyond refusalWaitMs without a run", async () => {
    let calls = 0;
    const t = setup([def("rippling", 1)], { rippling: ["x"] }, async () => {
      calls++;
      return ok;
    });
    const now = Date.now();
    writeFileSync(
      t.paths.learned,
      JSON.stringify({
        savedAt: now,
        lanes: {},
        breakers: {
          rippling: {
            "api.rippling.com": {
              trips: 1,
              openUntil: now + 30 * 60_000,
              lastRefusalAt: now,
            },
          },
        },
      }),
    );
    await t.sweep.run();
    expect(calls).toBe(0);
    expect(t.lane("rippling").refused).toBe(1);
    expect(t.lane("rippling").due).toBe(1);
    expect(readFileSync(t.paths.events, "utf8")).toMatch(
      /rippling: x skipped this pass: api\.rippling\.com refusing for 30 min/,
    );
  });

  it("saves breaker snapshots in learned.json", async () => {
    const t = setup([def("rippling", 1)], { rippling: ["x"] }, async (_source, lane) => {
      breakerFor(lane.limiterFor("rippling")).report("api.rippling.com", 403, {
        cfMitigated: true,
      });
      return refusedOutcome(30 * 60_000);
    });
    await t.sweep.run();
    const saved = JSON.parse(readFileSync(t.paths.learned, "utf8"));
    expect(saved.breakers.rippling["api.rippling.com"]).toMatchObject({ trips: 1 });
  });

  it("ignores learned breakers that are absent or invalid", async () => {
    const t = setup([def("rippling", 1)], { rippling: ["x"] }, async () => ok);
    writeFileSync(
      t.paths.learned,
      JSON.stringify({ savedAt: Date.now(), lanes: {}, breakers: "nonsense" }),
    );
    await t.sweep.run();
    expect(t.lane("rippling").done).toBe(1);
    expect(t.sweep.events.some((e) => e.includes("learned breakers ignored"))).toBe(true);
  });

  it("does not retry a permanent failure", async () => {
    let calls = 0;
    const t = setup([def("a", 1)], { a: ["gone", "fine"] }, async (source) => {
      calls++;
      return source.key === "gone"
        ? {
            outcome: outcome({ listingComplete: false, boardNotFound: true }),
            cost: { rows: 8, r2Puts: 0 },
          }
        : ok;
    });
    await t.sweep.run();
    expect(calls).toBe(2);
    expect(t.lane("a").failedPermanent).toBe(1);
    expect(t.lane("a").done).toBe(1);
  });

  it("changes lane concurrency while it runs when the control file is edited", async () => {
    let live = 0;
    let peak = 0;
    const t = setup(
      [def("a", 1)],
      { a: Array.from({ length: 30 }, (_, i) => `b${i}`) },
      async () => {
        peak = Math.max(peak, ++live);
        await sleep(30);
        live--;
        return ok;
      },
    );
    const done = t.sweep.run();
    await sleep(60);
    expect(peak).toBe(1);
    t.control({ lanes: { a: { concurrency: 3 } } });
    await until(() => peak === 3);
    expect(t.lane("a").settings.concurrency).toBe(3);
    await done;
  });

  it("pauses and resumes a lane from the control file", async () => {
    let started = 0;
    const t = setup(
      [def("a", 1), def("b", 1)],
      { a: ["1", "2", "3", "4", "5", "6"], b: ["1"] },
      async () => {
        started++;
        await sleep(15);
        return ok;
      },
    );
    t.control({ lanes: { a: { paused: true } } });
    const done = t.sweep.run();
    await until(() => t.lane("b").done === 1);
    await sleep(80);
    expect(t.lane("a").done).toBe(0);
    expect(t.lane("a").inFlight.size).toBe(0);
    t.control({ lanes: { a: { paused: false } } });
    expect(await done).toBe("finished");
    expect(t.lane("a").done).toBe(6);
    expect(started).toBe(7);
  });

  it("drains on stop: in-flight boards finish, nothing new starts", async () => {
    let started = 0;
    let finished = 0;
    const t = setup(
      [def("a", 3)],
      { a: Array.from({ length: 20 }, (_, i) => `b${i}`) },
      async () => {
        started++;
        await sleep(100);
        finished++;
        return ok;
      },
    );
    const done = t.sweep.run();
    await until(() => started === 3);
    expect(t.sweep.inFlightIds()).toHaveLength(3);
    t.control({ global: { stop: true } });
    expect(await done).toBe("stopped");
    expect(started).toBe(3);
    expect(finished).toBe(3);
    expect(JSON.parse(readFileSync(t.paths.status, "utf8")).state).toBe("stopped");
  });

  it("pauses every lane at the budget and resumes when it is raised", async () => {
    let started = 0;
    const t = setup([def("a", 1)], { a: ["1", "2", "3", "4", "5", "6"] }, async () => {
      started++;
      return { outcome: outcome(), cost: { rows: 600, r2Puts: 2 } };
    });
    t.control({ budget: { maxRowsWritten: 1000 } });
    const done = t.sweep.run();
    await until(() => started === 2);
    await sleep(100);
    expect(started).toBe(2);
    const status = t.sweep.status();
    expect(status.cost.budgetHeld).toBe(true);
    expect(status.cost.rowsWritten).toBe(1200);
    expect(status.lanes.a?.state).toBe("budget-hold");
    expect(readFileSync(t.paths.events, "utf8")).toMatch(/budget reached/);
    t.control({ budget: { maxRowsWritten: 100_000 } });
    await done;
    expect(started).toBe(6);
  });

  it("ignores invalid control edits with an event and keeps running", async () => {
    const t = setup([def("a", 1)], { a: ["1", "2"] }, async () => {
      await sleep(30);
      return ok;
    });
    t.control({
      lanes: { a: { concurrency: "lots", gapMs: -5 }, nope: { paused: true } },
      global: { maxInFlight: 0 },
    });
    expect(await t.sweep.run()).toBe("finished");
    const events = readFileSync(t.paths.events, "utf8");
    expect(events).toMatch(/control ignored: lanes\.a\.concurrency/);
    expect(events).toMatch(/unknown lane/);
    expect(t.lane("a").settings.concurrency).toBe(1);
  });

  it("gives a freed slot to the lane with the fewest boards in flight, not the first lane", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    // Lane a's boards hang; lane b's finish at once. With room for 4, b must keep its share.
    const t = setup(
      [def("a", 4), def("b", 4)],
      { a: ["1", "2", "3", "4", "5"], b: ["1", "2", "3", "4", "5", "6"] },
      async (source) => {
        if (source.platform === "a") await held;
        return ok;
      },
    );
    t.control({ global: { maxInFlight: 4 } });
    const run = t.sweep.run();
    // In a fixed order lane a takes every slot b frees and b stalls with 4 left.
    await until(() => t.lane("b").done === 6);
    release();
    expect(await run).toBe("finished");
  });

  it("shrinks in-flight capacity and pauses starts when ingest answers 503", async () => {
    const t = setup([def("a", 1)], { a: ["1"] }, async () => ok);
    t.sweep.observeApi(503, 10, 40);
    const status = t.sweep.status();
    expect(status.global.capacity).toBe(Math.floor(status.global.maxInFlight / 2));
    expect(status.global.startsPausedUntil).not.toBeNull();
    await t.sweep.run();
    expect(t.lane("a").done).toBe(1);
  });

  it("writes a status table with per-lane numbers", async () => {
    const t = setup([def("a", 1)], { a: ["1", "2"] }, async () => ok);
    await t.sweep.run();
    const status = JSON.parse(readFileSync(t.paths.status, "utf8"));
    expect(status.lanes.a).toMatchObject({ due: 2, done: 2, deferred: 0 });
    const text = formatStatus(status, t.sweep.events.slice(-3));
    expect(text).toMatch(/lane\s+state/);
    expect(text).toMatch(/a\s+done/);
  });
});

describe("work order", () => {
  const now = Date.parse("2026-11-21T12:00:00Z");
  const configured = [
    board("greenhouse", "old"),
    board("greenhouse", "never"),
    board("greenhouse", "fresh"),
    board("lever", "l1"),
    board("workday", "w1"),
  ];
  const state = (last: Record<string, number>) =>
    new Map(
      Object.entries(last).map(([id, lastCompleteRunAt]) => [
        id,
        {
          id,
          company: id,
          status: "active" as const,
          consecutiveFailures: 0,
          lastRunAt: null,
          lastCompleteRunAt,
        },
      ]),
    );
  const lanes = [def("greenhouse", 1), def("lever", 1)].map((l) => l);

  it("partitions by lane, never-synced first then oldest, and drops fresh boards", () => {
    const s = state({
      "greenhouse:old": now / 1000 - 90 * 3600,
      "greenhouse:fresh": now / 1000 - 3600,
    });
    const work = planSweep(configured, s as never, lanes, { staleHours: 20, now });
    expect(work.get("greenhouse")?.map((b) => b.key)).toEqual(["never", "old"]);
    expect(work.get("lever")?.map((b) => b.key)).toEqual(["l1"]);
    expect(work.has("workday")).toBe(false);
  });

  it("is a fixed list: the horizon is the start time, later state changes do not matter", () => {
    const s = state({ "greenhouse:old": now / 1000 - 90 * 3600 });
    const work = planSweep(configured, s as never, lanes, { staleHours: 20, now });
    // The board completes after the sweep started, another ages out: neither changes the plan.
    s.set("greenhouse:old", { ...s.get("greenhouse:old")!, lastCompleteRunAt: now / 1000 + 5 });
    expect(work.get("greenhouse")?.map((b) => b.key)).toContain("old");
    expect(work.get("greenhouse")).toHaveLength(3);
  });
});

describe("settings and classification", () => {
  it("setControl validates, stamps and merges", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ctl-")), "control.json");
    setControl(path, ["ashby"], "ashby", ["concurrency=2", "gapMs=500"], 1);
    setControl(path, ["ashby"], "global", ["maxInFlight=20"], 2);
    expect(() => setControl(path, ["ashby"], "ashby", ["concurrency=0"])).toThrow(/concurrency/);
    expect(() => setControl(path, ["ashby"], "nope", ["paused=true"])).toThrow(/Unknown lane/);
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(file.lanes.ashby).toEqual({ concurrency: 2, gapMs: 500 });
    expect(file.global).toEqual({ maxInFlight: 20 });
    expect(file._stamps["lanes.ashby.gapMs"]).toBe(1);
    expect(readEdits(file, ["ashby"]).errors).toEqual([]);
  });

  it("classifies errors and outcomes", () => {
    const http = (status: number) =>
      Object.assign(new Error("x"), {
        response: { status, headers: new Headers({ "retry-after": "7" }) },
      });
    expect(classifyError(http(503))).toMatchObject({ kind: "retryable", retryAfterMs: 7000 });
    expect(classifyError(http(409))).toMatchObject({ kind: "retryable", reason: "409 busy" });
    const conflict = (message: string, extra: object = {}) =>
      Object.assign(new Error(message), {
        response: { status: 409, headers: new Headers() },
        ...extra,
      });
    expect(classifyError(conflict("Run is not running"))).toEqual({
      kind: "retryable",
      reason: "run lapsed (409 not running)",
    });
    expect(classifyError(conflict("Source a:x is already running (run-1)"))).toEqual({
      kind: "retryable",
      reason: "409 busy",
      busy: true,
    });
    // ky keeps the body on `data`, not in the message.
    expect(
      classifyError(
        conflict("Request failed with status code 409: POST", {
          data: { error: "Run is not running" },
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "run lapsed (409 not running)" });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [
            {
              code: "http",
              message: "Upload failed: RUN IS NOT RUNNING",
              status: 409,
              retryable: true,
            },
          ],
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "run lapsed (409 not running)" });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [
            {
              code: "http",
              message: "Source a:x is already running (run-1)",
              status: 409,
              retryable: true,
            },
          ],
        }),
      ),
    ).toMatchObject({ kind: "retryable", busy: true });
    expect(
      classifyError(
        new HttpError(
          "blocked",
          "api.rippling.com refused 3 requests in a row (403 or 429); not asking again for 600 s",
          "https://api.rippling.com/jobs",
          0,
          600_000,
          "api.rippling.com",
          true,
        ),
      ),
    ).toMatchObject({
      kind: "refused",
      host: "api.rippling.com",
      retryAfterMs: 600_000,
    });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [
            {
              code: "blocked",
              message:
                "api.rippling.com refused 3 requests in a row (403 or 429); not asking again for 600 s",
              retryAfterMs: 600_000,
              host: "api.rippling.com",
              breaker: true,
            } as never,
          ],
        }),
      ),
    ).toMatchObject({
      kind: "refused",
      host: "api.rippling.com",
      retryAfterMs: 600_000,
    });
    // Ordinary 403 responses carrying Retry-After (even a long one or 0) are not breaker refusals.
    for (const retryAfterMs of [3_600_000, 0]) {
      expect(
        classifyError(
          new HttpError("http", "HTTP 403", "https://h.example.com/x", 403, retryAfterMs),
        ).kind,
      ).toBe("permanent");
      expect(
        classifyOutcome(
          outcome({
            listingComplete: false,
            issues: [
              {
                code: "http",
                message: "HTTP 403",
                status: 403,
                retryable: false,
                retryAfterMs,
              },
            ],
          }),
        ).kind,
      ).toBe("permanent");
    }
    // The egress guard also says blocked, but carries no breaker origin: it stays permanent.
    expect(
      classifyError(new HttpError("blocked", "Host not allowed: evil.com", "https://evil.com/x"))
        .kind,
    ).toBe("permanent");
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [{ code: "blocked", message: "Redirected off the allowlist" }],
        }),
      ).kind,
    ).toBe("permanent");
    expect(classifyError(http(422)).kind).toBe("permanent");
    expect(classifyError(new TypeError("fetch failed")).kind).toBe("retryable");
    expect(classifyError(new Error("invalid shape")).kind).toBe("permanent");
    expect(classifyError(new TypeError("Cannot read properties of undefined")).kind).toBe(
      "permanent",
    );
    expect(classifyOutcome(outcome()).kind).toBe("ok");
    expect(classifyOutcome(outcome({ seenIds: [], emptyIsAuthoritative: true })).kind).toBe("ok");
    expect(classifyOutcome(outcome({ seenIds: [], emptyIsAuthoritative: false }))).toEqual({
      kind: "permanent",
      reason: "empty listing (not authoritative)",
    });
    expect(classifyOutcome(outcome({ listingComplete: false, boardNotFound: true })).kind).toBe(
      "permanent",
    );
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [{ code: "http", message: "Request failed with status code 429" }],
        }),
      ).kind,
    ).toBe("retryable");
    expect(
      classifyOutcome(
        outcome({ listingComplete: false, issues: [{ code: "schema", message: "bad json" }] }),
      ).kind,
    ).toBe("permanent");
    // A skipped row is a note; the short page is why the listing is incomplete, and worth another try.
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [
            { code: "schema", message: "Workday posting without externalPath skipped" },
            {
              code: "pagination",
              message: "Workday short page at offset 1000: received 4 of 610 jobs",
            },
          ],
        }),
      ),
    ).toEqual({
      kind: "retryable",
      reason: "Workday short page at offset 1000: received 4 of 610 jobs",
    });
    // A refusal still wins over a gap: retrying a blocked board changes nothing.
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [
            { code: "pagination", message: "short page" },
            { code: "blocked", message: "redirect off the allowlist" },
          ],
        }),
      ).kind,
    ).toBe("permanent");
  });

  it("estimates cost from the run result", () => {
    expect(estimateCost({ applied: 10, closed: 2, descriptions: 10, firstRun: true })).toEqual({
      rows: 8 + 200 + 10,
      r2Puts: 10,
    });
    expect(estimateCost({ applied: 10, closed: 0, descriptions: 3, firstRun: false }).rows).toBe(
      38,
    );
  });
});

describe("guardedFetch", () => {
  it("passes responses through before the sweep exists (planning reads the source list first)", async () => {
    const fetchIt = guardedFetch(
      async () => new Response("ok", { status: 200 }),
      () => undefined,
    );
    expect((await fetchIt("https://api.test/v1/sources")).status).toBe(200);
  });

  it("reports status, latency and start time to the sweep once it exists", async () => {
    const seen: unknown[][] = [];
    const fetchIt = guardedFetch(
      async () => new Response("busy", { status: 503 }),
      () =>
        ({
          observeApi: (...args: unknown[]) => seen.push(args),
        }) as unknown as Sweep,
    );
    await fetchIt("https://api.test/v1/runs");
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe(503);
    expect(seen[0]![1]).toEqual(expect.any(Number));
    expect(seen[0]![3]).toEqual(expect.any(Number));
  });

  it("withErrorText carries the API error body into the message for classification", async () => {
    const error = Object.assign(new Error("Request failed with status code 409: POST"), {
      response: { status: 409, headers: new Headers() },
      data: { error: "Run is not running" },
    });
    const wrapped = await withErrorText(() => Promise.reject(error)).catch((e) => e as Error);
    expect(wrapped.message).toContain("Run is not running");
    expect(classifyError(wrapped)).toEqual({
      kind: "retryable",
      reason: "run lapsed (409 not running)",
    });
    expect(
      classifyOutcome(
        outcome({
          listingComplete: false,
          issues: [
            {
              code: "http",
              message: `Upload failed: ${wrapped.message}`,
              status: 409,
              retryable: true,
            },
          ],
        }),
      ),
    ).toEqual({ kind: "retryable", reason: "run lapsed (409 not running)" });
  });
});

describe("timings", () => {
  const timings = (over: Partial<Timings> = {}): Timings => ({
    listMs: 600,
    diffMs: 50,
    detailMs: 400,
    cpuMs: 100,
    uploadMs: 30,
    finalizeMs: 20,
    limiterWaitMs: 300,
    retryWaitMs: 100,
    sourceRequests: 20,
    ingestCalls: 5,
    bytesIn: 1000,
    wallMs: 1200,
    ...over,
  });

  it("shares are computed with the waits taken out of the source time", () => {
    const lt = new LaneTimings();
    lt.record(timings());
    const s = lt.summary();
    // source 1000 - 400 waits = 600; limiter 300; cpu 100; ingest 100; retry 100; total 1200
    expect(s.shares).toEqual({
      source: 0.5,
      limiterWait: 0.25,
      cpu: 0.083,
      ingest: 0.083,
      retryWait: 0.083,
    });
    expect(s.requestsPerSecPerBoard).toBeCloseTo(16.67, 1);
    expect(sharesLine(s.shares)).toBe(
      "source 50%, limiter wait 25%, cpu 8%, ingest 8%, retry waits 8%",
    );
  });

  it("p50 and p90 of board wall time", () => {
    const lt = new LaneTimings();
    for (let i = 1; i <= 10; i++) lt.record(timings(), i * 1000);
    const s = lt.summary();
    expect(s.wallP50Ms).toBe(5000);
    expect(s.wallP90Ms).toBe(9000);
  });

  it("splits the source time into paging and posting fetches", () => {
    const lt = new LaneTimings();
    lt.record(timings()); // list 600, detail 400
    expect(lt.summary().phases).toEqual({ list: 0.6, detail: 0.4 });
    const paging = new LaneTimings();
    paging.record(timings({ listMs: 1000, detailMs: 0, limiterWaitMs: 0, retryWaitMs: 0 }));
    const w = paging.takeWindow()!;
    expect(w.phases.list).toBe(1);
    expect(bottleneckMessage("workday", w.top, w.shares, 2, w.phases)).toMatch(
      /\d+% of time in source responses, 100% of it paging the listing: more boards in parallel, not perHost/,
    );
  });

  it("names the dominant bottleneck, with the perHost hint for the limiter", () => {
    const lt = new LaneTimings();
    lt.record(timings({ listMs: 900, detailMs: 0, limiterWaitMs: 800, retryWaitMs: 0 }));
    const w = lt.takeWindow()!;
    expect(w.top).toBe("limiterWait");
    expect(bottleneckMessage("smartrecruiters", w.top, w.shares, 3)).toMatch(
      /smartrecruiters: \d+% of time waiting on the host limiter \(perHost 3\): room to raise perHost/,
    );
    expect(lt.takeWindow()).toBeNull();
  });

  it("the sweep aggregates per lane, reports it in status and the formatted table, and logs an event", async () => {
    const run: RunBoard = async () => {
      await sleep(10);
      return {
        outcome: outcome({ timings: timings({ wallMs: 10 }) }),
        cost: { rows: 1, r2Puts: 0 },
      };
    };
    const { sweep } = setup([def("workday", 2)], { workday: ["a", "b", "c"] }, run);
    await sweep.run();
    const t = sweep.status().lanes.workday!.timings;
    expect(t.boards).toBe(3);
    expect(t.sourceRequests).toBe(60);
    expect(t.shares.source).toBe(0.5);
    const text = formatStatus(sweep.status(), []);
    expect(text).toContain("where the time goes");
    expect(text).toContain("workday: source 50%, limiter wait 25%");
    expect(JSON.parse(JSON.stringify(sweep.status())).lanes.workday.timings.shares.cpu).toBe(0.083);
    await until(() => sweep.events.some((e) => e.includes("workday: ")), 500).catch(() => {});
  });

  it("emits a bottleneck event per lane each interval", async () => {
    const run: RunBoard = async () => {
      await sleep(5);
      return { outcome: outcome({ timings: timings() }), cost: { rows: 1, r2Puts: 0 } };
    };
    const many = Array.from({ length: 40 }, (_, i) => `b${i}`);
    const { sweep } = setup([def("workday", 1)], { workday: many }, run);
    await sweep.run();
    expect(sweep.events.some((e) => e.includes("of time in source responses"))).toBe(true);
  });
});

it("refuses to overwrite corrupt or invalid control files", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ctl-corrupt-")), "control.json");
  for (const original of ["{broken", "[]", "null", '{"global":{"maxInFlight":0}}']) {
    writeFileSync(path, original);
    expect(() => setControl(path, ["ashby"], "global", ["paused=false"])).toThrow();
    expect(readFileSync(path, "utf8")).toBe(original);
  }
});

it("classifies structured failures independently of numbers in their text", () => {
  const partial = { listingComplete: false, detailsComplete: false };
  expect(
    classifyOutcome(
      outcome({
        ...partial,
        issues: [
          {
            code: "http",
            message: "404 is part of this URL",
            retryable: true,
            status: 429,
            retryAfterMs: 1000,
          },
        ],
      }),
    ),
  ).toMatchObject({ kind: "retryable", retryAfterMs: 1000 });
  expect(
    classifyOutcome(
      outcome({
        ...partial,
        issues: [{ code: "schema", message: "row 503 is invalid", retryable: false }],
      }),
    ),
  ).toMatchObject({ kind: "permanent" });
});
