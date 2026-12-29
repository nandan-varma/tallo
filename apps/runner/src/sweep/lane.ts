import type { SourceConfig } from "@tallo/contracts";
import {
  type BreakerSnapshot,
  breakerFor,
  createHostLimiter,
  type HostLimiter,
  podKey,
} from "@tallo/http";
import { requestHosts } from "@tallo/platforms";
import PQueue from "p-queue";
import { z } from "zod";
import type { LaneDef, LaneSettings } from "./settings.ts";

export interface Tuning {
  /** Clean boards in a row before a lane raises its concurrency by one and shrinks its gap. */
  cleanBoards: number;
  /** One 429 burst reduces a lane once per this window. */
  decreaseWindowMs: number;
  /** First gap after a 429 that came without Retry-After (Microsoft answers plain 429s). */
  noRetryAfterGapMs: number;
  /** First gap after a 429 that came with Retry-After. */
  retryAfterGapMs: number;
  gapCapMs: number;
  /** Cap on how long one Retry-After may hold a lane. */
  maxRetryAfterMs: number;
  /** Deferral: first delay, doubled per attempt, jittered, capped. */
  deferBaseMs: number;
  deferCapMs: number;
  /** A board is tried this many times, then marked stuck. */
  maxAttempts: number;
  /** 409 busy (another run holds the board): first delay, doubled, jittered, capped. Not counted in maxAttempts. */
  busyBaseMs: number;
  busyCapMs: number;
  /** How long a held board is retried, from its first 409: the run lease (30 silent minutes) plus a margin. */
  busyMaxMs: number;
  /** A host refusal longer than this skips the board for the rest of the pass instead of waiting. */
  refusalWaitMs: number;
  /** A host's gap after a 429 without Retry-After, and the clean requests that halve it. */
  hostFirstGapMs: number;
  hostCleanRequests: number;
  /** One host's gap never grows past this: at 2 minutes a request a big board never finishes. */
  hostGapCapMs: number;
  /** A host's gap halves after this long without a 429, so a hold-down does not cost the evening. */
  hostRecoverMs: number;
  /** A lane-wide gap that drew a 429 stops guarding (its 25% margin decays) after this long without one. */
  badGapForgetMs: number;
  /**
   * 429s on this many distinct hosts inside the window reduce a multi-host lane - or on half of the hosts it
   * has boards on, whichever is larger: two complaining tenants out of twenty are not the lane's problem.
   */
  hostsToReduce: number;
  hostWindowMs: number;
  /** Clean requests in a row before perHost rises by one (while below its ceiling and not held down). */
  perHostCleanRequests: number;
  /** After a 429 halves perHost, it may not rise again for this long. */
  perHostHoldMs: number;
  /** A perHost that drew a 429 stays off limits (the cap is one below it) for this long. */
  perHostBadMs: number;
}

export const TUNING: Tuning = {
  cleanBoards: 5,
  decreaseWindowMs: 10_000,
  noRetryAfterGapMs: 8000,
  retryAfterGapMs: 500,
  gapCapMs: 120_000,
  maxRetryAfterMs: 10 * 60_000,
  deferBaseMs: 60_000,
  deferCapMs: 30 * 60_000,
  maxAttempts: 4,
  busyBaseMs: 2 * 60_000,
  busyCapMs: 15 * 60_000,
  busyMaxMs: 40 * 60_000,
  refusalWaitMs: 15 * 60_000,
  hostFirstGapMs: 2000,
  hostCleanRequests: 10,
  hostGapCapMs: 30_000,
  hostRecoverMs: 120_000,
  badGapForgetMs: 30 * 60_000,
  hostsToReduce: 2,
  hostWindowMs: 60_000,
  perHostCleanRequests: 150,
  perHostHoldMs: 60_000,
  perHostBadMs: 30 * 60_000,
};

/** What a lane learned about its hosts, kept between sweeps in learned.json. */
export const learnedLaneSchema = z.object({
  at: z.number().finite().nonnegative(),
  perHost: z.number().int().min(1).max(64),
  gapMs: z.number().finite().min(0).max(600_000),
  last429At: z.number().finite().nonnegative().nullable(),
  perHostBad: z.number().int().min(1).max(64).nullable(),
  badGap: z.number().finite().min(0).max(600_000).optional(),
  hosts: z.record(
    z.string(),
    z.object({
      gap: z.number().finite().min(0).max(600_000),
      last429At: z.number().finite().nonnegative(),
    }),
  ),
});
export type LearnedLane = z.infer<typeof learnedLaneSchema>;

/** Host breaker state kept in learned.json, keyed by platform then host key. */
export const learnedBreakerSchema = z.object({
  trips: z.number().int().nonnegative(),
  openUntil: z.number().finite().nonnegative(),
  lastRefusalAt: z.number().finite().nonnegative(),
});
export const learnedBreakersSchema = z.record(
  z.string(),
  z.record(z.string(), learnedBreakerSchema),
);
export type LearnedBreakers = z.infer<typeof learnedBreakersSchema>;

/** The pod a board's requests go to, when its platform limits per pod (Workday, Oracle Cloud). */
export function boardGroup(source: SourceConfig): string | undefined {
  if (source.platform === "workday") {
    const wd = (source.params as Record<string, unknown> | undefined)?.wd;
    return typeof wd === "string" ? `${wd}.myworkdayjobs.com` : undefined;
  }
  if (source.platform === "oraclecloud") {
    const key = podKey(source.key);
    return key === source.key.toLowerCase() ? undefined : key;
  }
  return undefined;
}

const nameOf = (id: string) => id.slice(id.indexOf(":") + 1);

interface HostState {
  /** Boards this pod may have in flight after its own 429s; 0 = the lane's perHost. */
  limit: number;
  cleanReq: number;
  r429: number;
  /** This host's own minimum request gap; 0 = none beyond the lane's. */
  gap: number;
  clean: number;
  last429: number;
  lastDecrease: number;
  /** When this host's gap last changed (429 up or quiet recovery down). */
  lastGapAt: number;
}

export interface Deferred {
  source: SourceConfig;
  attempts: number;
  notBefore: number;
  reason: string;
}

export type Emit = (message: string) => void;

/** One platform group: its queue, its host limits, its failures, and the AIMD that tunes them. */
export class Lane {
  readonly name: string;
  readonly platforms: string[];
  readonly settings: LaneSettings;
  /** Boards this lane was given; a board the owner skips mid-pass leaves it. */
  due: number;
  /** Boards not started yet, in work order. */
  pending: SourceConfig[];
  deferred: Deferred[] = [];
  inFlight = new Map<string, number>();
  done = 0;
  failedPermanent = 0;
  stuck = 0;
  /** Boards dropped from this pass because their host refused us for longer than refusalWaitMs. */
  refused = 0;
  /** Boards a refill may not queue again before the time given: failed for good, stuck, refused or held. */
  private parked = new Map<string, number>();
  /** Host key -> id of the single probe board this lane started for a tripped breaker. */
  private probeBoard = new Map<string, string>();
  private probePlatform = new Map<string, string>();
  /** Breaker host keys each board was seen requesting earlier in this pass. */
  private seenHosts = new Map<string, Set<string>>();
  requests = 0;
  r429 = 0;
  errors: string[] = [];
  /** No new board starts before this (a Retry-After). */
  cooldownUntil = 0;
  completions: number[] = [];
  requestStamps: number[] = [];
  private cleanStreak = 0;
  private lastDecrease = -Infinity;
  private burst = 0;
  /** The largest gap at which a 429 still came: the gap never shrinks to within 25% of it. */
  private badGap = 0;
  private badGapForgotAt = -Infinity;
  private gapRecoveredAt = -Infinity;
  private baseGap: number;
  private perHostClean = 0;
  private perHostHoldUntil = 0;
  private perHostBad = 0;
  private perHostBadAt = 0;
  private last429At = 0;
  /** Why perHost last changed: shown in status. */
  perHostWhy = "start";
  /** True when this sweep started from learned limits. */
  learned = false;
  private limiters = new Map<string, HostLimiter>();
  /** Lane-wide request pacer, shared by every host of the lane (an IP-wide limit across pods). */
  private pacer: PQueue | undefined;
  private hosts = new Map<string, HostState>();
  private groups = new Map<string, string>();
  private readonly multiHost: boolean;
  private floors: LaneDef["floors"];

  private tuning: Tuning;
  private emit: Emit;

  constructor(def: LaneDef, boards: SourceConfig[], tuning: Tuning, emit: Emit) {
    this.tuning = tuning;
    this.emit = emit;
    this.name = def.name;
    this.platforms = def.platforms;
    this.settings = { ...def.settings };
    this.baseGap = def.settings.gapMs;
    this.floors = def.floors;
    this.multiHost = def.multiHost === true;
    if (def.maxRequestsPerSecond !== undefined)
      this.pacer = new PQueue({
        concurrency: 1_000,
        intervalCap: 1,
        interval: Math.max(1, Math.ceil(1000 / def.maxRequestsPerSecond)),
      });
    this.pending = boards;
    this.due = boards.length;
  }

  /** The host limiter for one platform: the lane's limits, tightened by the platform's own floor and pacer. */
  limiterFor(platform: string): HostLimiter {
    let limiter = this.limiters.get(platform);
    if (!limiter) {
      const inner = createHostLimiter({ ...this.limitsFor(platform), hostKey: podKey });
      for (const [host, h] of this.hosts) if (h.gap > 0) inner.setHostInterval?.(host, h.gap);
      const pace = this.pacer;
      limiter = pace
        ? {
            run: <T>(host: string, task: () => Promise<T>) =>
              pace.add(() => inner.run(host, task)) as Promise<T>,
            setLimits: (limits) => inner.setLimits(limits),
            ...(inner.setHostInterval
              ? { setHostInterval: (host, ms) => inner.setHostInterval?.(host, ms) }
              : {}),
          }
        : inner;
      this.limiters.set(platform, limiter);
    }
    return limiter;
  }

  private limitsFor(platform: string) {
    const floor = this.floors?.[platform];
    return {
      perHostConcurrency: Math.min(this.settings.perHost, floor?.perHost ?? Infinity),
      minHostIntervalMs: Math.max(this.settings.gapMs, floor?.gapMs ?? 0),
    };
  }

  /** Push the current perHost and gap into every limiter of the lane. */
  applyLimits(): void {
    for (const [platform, limiter] of this.limiters) limiter.setLimits(this.limitsFor(platform));
  }

  /** The gap clean boards may probe down to: the lane's `floorMs`, else the configured gap. */
  private gapFloor(): number {
    return this.settings.floorMs ?? this.baseGap;
  }

  /** The owner sets a gap: it is also the floor AIMD shrinks back to. */
  setGap(gapMs: number): void {
    this.baseGap = gapMs;
    this.settings.floorMs = gapMs;
    this.settings.gapMs = gapMs;
    this.applyLimits();
  }

  setConcurrency(n: number): void {
    this.settings.concurrency = n;
    if (n > this.settings.ceiling) this.settings.ceiling = n;
  }

  setCeiling(n: number): void {
    this.settings.ceiling = n;
    if (this.settings.concurrency > n) this.settings.concurrency = n;
  }

  /** Every response of the lane's hosts. A 429 reduces the lane; Retry-After holds it. */
  observe(status: number, retryAfterMs: number | undefined, now: number, host?: string): void {
    this.requests++;
    this.requestStamps.push(now);
    const key = host ? podKey(host) : undefined;
    if (status === 429) this.on429(retryAfterMs, now, key);
    else {
      if (key) this.onHostClean(key, now);
      this.maybeRaisePerHost(now);
    }
  }

  /** Per-host in-flight cap the lane may probe up to: its ceiling, and one below a value that drew a 429 lately. */
  private perHostCap(now: number): number {
    const s = this.settings;
    const bad = this.perHostBad > 0 && now - this.perHostBadAt < this.tuning.perHostBadMs;
    return bad ? Math.max(1, Math.min(s.perHostCeiling, this.perHostBad - 1)) : s.perHostCeiling;
  }

  /**
   * Additive increase after enough clean requests: one more request in parallel, and one step faster on the
   * start gap. Waiting for whole boards would never reach a lane that has one two hour board (Walmart, Apple,
   * Microsoft), which is exactly the lane a 700 ms start gap costs the most.
   */
  private maybeRaisePerHost(now: number): void {
    const s = this.settings;
    if (++this.perHostClean < this.tuning.perHostCleanRequests) return;
    if (now < this.perHostHoldUntil) return;
    this.perHostClean = 0;
    const before = s.perHost;
    if (s.perHost < this.perHostCap(now)) {
      s.perHost = before + 1;
      this.perHostWhy = `+1 after ${this.tuning.perHostCleanRequests} clean requests`;
      this.emit(`${this.name}: perHost ${before} -> ${s.perHost} (ceiling ${s.perHostCeiling})`);
    }
    const floor = this.clampGap(Math.ceil(this.badGap * 1.25));
    const gapBefore = s.gapMs;
    if (gapBefore > floor) {
      s.gapMs = Math.max(floor, Math.floor(gapBefore / 2));
      this.emit(
        `${this.name}: ${this.tuning.perHostCleanRequests} clean requests, gap ${gapBefore} -> ${s.gapMs} ms (floor ${floor})`,
      );
    }
    this.applyLimits();
  }

  /** Multiplicative decrease on a 429: halve (floor 1), hold down before probing up again. */
  private lowerPerHost(now: number): void {
    const s = this.settings;
    const before = s.perHost;
    this.perHostClean = 0;
    this.last429At = now;
    this.perHostHoldUntil = now + this.tuning.perHostHoldMs;
    if (before > 1) {
      this.perHostBad = before;
      this.perHostBadAt = now;
    }
    s.perHost = Math.max(1, Math.floor(before / 2));
    this.perHostWhy = `429 at ${before}, halved, held ${Math.round(this.tuning.perHostHoldMs / 1000)} s`;
    this.applyLimits();
  }

  /** Parallel detail fetches inside one board: follows perHost (and the platform's own cap), at most 8. */
  detailConcurrency(platform: string): number {
    const floor = this.floors?.[platform]?.perHost ?? Infinity;
    return Math.max(1, Math.min(this.settings.perHost, floor, 8));
  }

  /** The owner sets perHost directly; the ceiling follows if it is below. */
  setPerHost(n: number): void {
    this.settings.perHost = n;
    if (n > this.settings.perHostCeiling) this.settings.perHostCeiling = n;
    this.perHostWhy = "set by owner";
    this.applyLimits();
  }

  setPerHostCeiling(n: number): void {
    this.settings.perHostCeiling = n;
    if (this.settings.perHost > n) {
      this.settings.perHost = n;
      this.applyLimits();
    }
    this.perHostWhy = "ceiling set by owner";
  }

  /** The slowest lane gap: for a multi-host lane it is every host's floor, so no more than a host's own cap. */
  private gapCap(): number {
    return this.multiHost ? this.tuning.hostGapCapMs : this.tuning.gapCapMs;
  }

  /** `gap` within the cap, but never under the lane's floor (its configured or ordered gap wins over the cap). */
  private clampGap(gap: number): number {
    return Math.max(this.gapFloor(), Math.min(this.gapCap(), gap));
  }

  /** What to persist; null when the lane made no request this sweep. */
  snapshot(now: number): LearnedLane | null {
    if (this.requests === 0) return null;
    const hosts: LearnedLane["hosts"] = {};
    for (const [host, h] of this.hosts)
      if (h.gap > 0 || h.last429 > 0)
        hosts[host] = { gap: h.gap, last429At: Math.max(0, h.last429) };
    return {
      at: now,
      perHost: this.settings.perHost,
      gapMs: this.settings.gapMs,
      last429At: this.last429At || null,
      perHostBad: this.perHostBad || null,
      badGap: this.badGap,
      hosts,
    };
  }

  /** Persisted breaker snapshots per platform limiter. */
  breakerSnapshots(): Record<string, Record<string, BreakerSnapshot>> {
    const out: Record<string, Record<string, BreakerSnapshot>> = {};
    for (const [platform, limiter] of this.limiters) out[platform] = breakerFor(limiter).snapshot();
    return out;
  }

  /** Restore one platform's breakers before the first pump. Gating reads the breaker state directly. */
  restoreBreakers(platform: string, hosts: Record<string, BreakerSnapshot>, now: number): void {
    breakerFor(this.limiterFor(platform)).restore(hosts, now);
  }

  /** Remember a host key this board requested earlier in this pass (from laneFetch's hostOf). */
  noteHost(source: SourceConfig, host: string): void {
    let seen = this.seenHosts.get(source.id);
    if (!seen) {
      seen = new Set();
      this.seenHosts.set(source.id, seen);
    }
    seen.add(podKey(host));
  }

  /** A board attempt finished: release any probe reservation held for it. */
  boardFinished(source: SourceConfig): void {
    for (const [host, id] of [...this.probeBoard])
      if (id === source.id) {
        this.probeBoard.delete(host);
        this.probePlatform.delete(host);
      }
  }

  /** Keep a board out of refills until `until`. */
  park(id: string, until: number): void {
    this.parked.set(id, Math.max(until, this.parked.get(id) ?? 0));
  }

  /**
   * Queue boards that came due while the sweep ran. A board already queued, running or parked is left out, so a
   * refill never runs a board twice at once nor retries one this sweep gave up on. Pinned boards go first.
   * Returns how many were added.
   */
  add(sources: SourceConfig[], now: number, pinned: ReadonlySet<string>): number {
    const known = new Set([
      ...this.pending.map((s) => s.id),
      ...this.deferred.map((d) => d.source.id),
      ...this.inFlight.keys(),
    ]);
    for (const [id, until] of this.parked) if (until <= now) this.parked.delete(id);
    const fresh = sources.filter((s) => !known.has(s.id) && !this.parked.has(s.id));
    if (!fresh.length) return 0;
    const queue = [...this.pending, ...fresh];
    this.pending = [
      ...queue.filter((s) => pinned.has(s.id)),
      ...queue.filter((s) => !pinned.has(s.id)),
    ];
    this.due += fresh.length;
    return fresh.length;
  }

  /** Drop a board for the rest of this pass because its host refuses us longer than refusalWaitMs. */
  skipRefused(source: SourceConfig, host: string, retryAfterMs: number, now: number): void {
    this.park(source.id, now + retryAfterMs);
    this.refused++;
    this.emit(
      `${this.name}: ${nameOf(source.id)} skipped this pass: ${host || boardGroup(source) || source.platform} refusing for ${Math.ceil(retryAfterMs / 60_000)} min`,
    );
  }

  private breakerOf(source: SourceConfig) {
    return breakerFor(this.limiterFor(source.platform));
  }

  /** Host keys whose breaker gates this board: the platform's concrete request hosts plus seen hosts. */
  private candidateHosts(source: SourceConfig): string[] {
    const out = new Set<string>();
    for (const host of requestHosts(source)) out.add(podKey(host));
    for (const host of this.seenHosts.get(source.id) ?? []) out.add(host);
    return [...out];
  }

  private breakerState(source: SourceConfig, host: string) {
    const state = this.breakerOf(source).state(host);
    if (!state.tripped && this.probePlatform.get(host) === source.platform) {
      this.probeBoard.delete(host);
      this.probePlatform.delete(host);
    }
    return state;
  }

  /** Whether the breaker holds this board: open, probing, or waiting on a probe board this lane started. */
  private heldByBreaker(source: SourceConfig): boolean {
    for (const host of this.candidateHosts(source)) {
      const state = this.breakerState(source, host);
      if (state.openMs > 0 || state.probing) return true;
      if (state.tripped && this.probeBoard.has(host)) return true;
    }
    return false;
  }

  private longRefusal(source: SourceConfig): { host: string; openMs: number } | undefined {
    let worst: { host: string; openMs: number } | undefined;
    for (const host of this.candidateHosts(source)) {
      const { openMs } = this.breakerState(source, host);
      if (openMs > this.tuning.refusalWaitMs && (!worst || openMs > worst.openMs))
        worst = { host, openMs };
    }
    return worst;
  }

  /** True when the lane has ready boards but every one of them is held by a host breaker. */
  readyHeldByRefusal(now: number): boolean {
    const ready = [
      ...this.pending,
      ...this.deferred.filter((d) => d.notBefore <= now).map((d) => d.source),
    ];
    return ready.length > 0 && ready.every((s) => this.heldByBreaker(s));
  }

  /** Start from what an earlier sweep learned. The caller has already dropped stale entries. */
  applyLearned(l: LearnedLane, now: number): void {
    const s = this.settings;
    s.perHost = Math.max(1, Math.min(l.perHost, s.perHostCeiling));
    // Cap the restored gap to the configured start or twice it: one bad 429 storm (30 s per request on a pod,
    // 64 s on a single host) lasted days in learned.json and starved the lane. A faster learned gap (probed
    // below the configured start) is kept; a poisoned bad-gap margin above the cap is forgotten.
    const cap = this.baseGap > 0 ? Math.max(this.gapFloor(), this.baseGap * 2) : this.gapCap();
    s.gapMs = Math.min(this.clampGap(l.gapMs), cap);
    const bad = l.badGap ?? 0;
    this.badGap = bad > cap ? 0 : Math.min(this.gapCap(), bad);
    if (l.perHostBad) {
      this.perHostBad = l.perHostBad;
      this.perHostBadAt = l.last429At ?? l.at;
    }
    if (l.last429At) {
      this.last429At = l.last429At;
      // The clock recovery of a learned gap counts from its last 429, not from this start.
      this.lastDecrease = l.last429At;
    }
    for (const [host, h] of Object.entries(l.hosts))
      this.hosts.set(host, {
        limit: 0,
        cleanReq: 0,
        r429: 0,
        gap: h.gap,
        clean: 0,
        last429: h.last429At || -Infinity,
        lastDecrease: -Infinity,
        lastGapAt: h.last429At || -Infinity,
      });
    this.perHostWhy = `learned ${Math.round((now - l.at) / 60_000)} min ago`;
    this.learned = true;
    this.applyLimits();
  }

  /** Hosts with their own gap right now, and the largest of those gaps. */
  hostSlowdown(): { slowed: number; worstGapMs: number } {
    let slowed = 0;
    let worstGapMs = 0;
    for (const h of this.hosts.values())
      if (h.gap > 0) {
        slowed++;
        worstGapMs = Math.max(worstGapMs, h.gap);
      }
    return { slowed, worstGapMs };
  }

  private setHostGap(host: string, h: HostState, gap: number, now: number): void {
    h.gap = gap;
    h.lastGapAt = now;
    for (const limiter of this.limiters.values()) limiter.setHostInterval?.(host, gap);
  }

  /** A clean response from a pod: after enough in a row its gap halves, then goes, and its board limit grows. */
  private onHostClean(host: string, now: number): void {
    const h = this.hosts.get(host);
    if (!h) return;
    if (h.limit > 0 && ++h.cleanReq >= this.tuning.perHostCleanRequests) {
      h.cleanReq = 0;
      h.limit = h.limit + 1 >= this.settings.perHost ? 0 : h.limit + 1;
    }
    if (h.gap === 0 || ++h.clean < this.tuning.hostCleanRequests) return;
    h.clean = 0;
    const half = Math.floor(h.gap / 2);
    this.setHostGap(host, h, half <= this.settings.gapMs || half < 250 ? 0 : half, now);
  }

  on429(retryAfterMs: number | undefined, now: number, rawHost?: string): void {
    const host = rawHost ? podKey(rawHost) : undefined;
    if (this.multiHost && host) {
      this.onHost429(retryAfterMs, now, host);
      return;
    }
    this.laneWide429(retryAfterMs, now);
  }

  /** A 429 on one host of a multi-host lane: slow that host; reduce the lane only when several hosts say so. */
  private onHost429(retryAfterMs: number | undefined, now: number, host: string): void {
    const t = this.tuning;
    let h = this.hosts.get(host);
    if (!h) {
      h = {
        limit: 0,
        cleanReq: 0,
        r429: 0,
        gap: 0,
        clean: 0,
        last429: -Infinity,
        lastDecrease: -Infinity,
        lastGapAt: now,
      };
      this.hosts.set(host, h);
    }
    this.r429++;
    h.r429++;
    h.clean = 0;
    h.cleanReq = 0;
    h.last429 = now;
    if (now - h.lastDecrease >= t.decreaseWindowMs)
      h.limit = Math.max(1, Math.floor((h.limit || this.settings.perHost) / 2));
    if (now - h.lastDecrease >= t.decreaseWindowMs) {
      h.lastDecrease = now;
      const before = Math.max(h.gap, this.settings.gapMs);
      const next =
        retryAfterMs !== undefined
          ? Math.max(before * 2, Math.min(retryAfterMs, t.maxRetryAfterMs))
          : before < t.hostFirstGapMs
            ? t.hostFirstGapMs
            : before * 2;
      this.setHostGap(host, h, Math.min(t.hostGapCapMs, next), now);
      const ra =
        retryAfterMs === undefined ? "" : `, Retry-After ${Math.round(retryAfterMs / 1000)} s`;
      this.emit(`${this.name}: ${host} 429${ra}, host gap ${before} -> ${h.gap} ms`);
    }
    let recent = 0;
    for (const other of this.hosts.values()) if (now - other.last429 <= t.hostWindowMs) recent++;
    // Punish the lane only when enough of its pods are unhappy at once. Each pod already has its own gap and board
    // limit, so one tenant's 429 must not slow the twenty that are fine.
    const threshold = Math.max(t.hostsToReduce, Math.ceil(this.hostsBusy() / 2));
    if (recent >= threshold) this.laneWide429(undefined, now, true);
  }

  /** Pods that currently have at least one board running. */
  private hostsBusy(): number {
    const pod = new Set<string>();
    for (const id of this.inFlight.keys()) {
      const g = this.groups.get(id);
      if (g) pod.add(g);
    }
    return pod.size;
  }

  /**
   * `fromHosts`: many of the lane's pods said 429 at once. The lane then slows its own start gap - the floor every
   * pod's limiter honours - and leaves concurrency alone: halving a wide lane starves every healthy pod, and a lane
   * of one board would stop starting boards entirely. Each host still has its own gap on top of this one.
   */
  private laneWide429(retryAfterMs: number | undefined, now: number, fromHosts = false): void {
    if (!fromHosts) this.r429++;
    this.burst++;
    this.cleanStreak = 0;
    if (retryAfterMs !== undefined)
      this.cooldownUntil = Math.max(
        this.cooldownUntil,
        now + Math.min(retryAfterMs, this.tuning.maxRetryAfterMs),
      );
    // One reduction per burst: a lane of 6 boards answers 429 six times at once.
    if (now - this.lastDecrease < this.tuning.decreaseWindowMs) return;
    this.lastDecrease = now;
    const s = this.settings;
    const gap = s.gapMs;
    this.badGap = Math.min(this.gapCap(), Math.max(this.badGap, gap));
    // Geometric backoff. Without Retry-After the host gives no hint, so start high and learn downwards.
    const next =
      retryAfterMs !== undefined
        ? Math.max(gap * 2, this.tuning.retryAfterGapMs)
        : gap < this.tuning.noRetryAfterGapMs
          ? this.tuning.noRetryAfterGapMs
          : gap * 2;
    const before = s.concurrency;
    const perHostBefore = this.settings.perHost;
    if (fromHosts) {
      // Broad 429: slow the rate the whole lane may start requests at. Parallelism stays, so the pods that are fine
      // keep working; a pod that complained has its own larger gap on top of this. This gap is every host's floor,
      // so it stops at the host cap: minutes per request per host would stall a Workday board (~1,450 requests)
      // for a day, and the lane's board limit is what bounds an IP-wide throttle.
      s.gapMs = this.clampGap(Math.max(gap * 2, this.tuning.retryAfterGapMs));
      this.applyLimits();
    } else {
      s.concurrency = Math.max(1, Math.floor(s.concurrency / 2));
      s.gapMs = this.clampGap(next);
      this.applyLimits();
      this.lowerPerHost(now);
    }
    const ra =
      retryAfterMs === undefined ? "" : `, Retry-After ${Math.round(retryAfterMs / 1000)} s`;
    this.emit(
      fromHosts
        ? `${this.name}: 429 on ${this.tuning.hostsToReduce}+ hosts, gap ${gap} -> ${s.gapMs} ms`
        : `${this.name}: 429 x${this.burst}${ra}, concurrency ${before} -> ${s.concurrency}, gap ${gap} -> ${s.gapMs} ms, perHost ${perHostBefore} -> ${s.perHost}`,
    );
    this.burst = 0;
  }

  /**
   * A board finished without trouble. After enough in a row, additive increase and a smaller gap.
   * The gap may probe below the configured start (down to `floorMs`) while no 429 has come, and the 25%
   * margin around a gap that did 429 fades after `badGapForgetMs`: a bad minute must not cost the sweep.
   */
  onClean(now?: number): void {
    if (++this.cleanStreak < this.tuning.cleanBoards) return;
    this.cleanStreak = 0;
    const s = this.settings;
    const concurrency = Math.min(s.ceiling, s.concurrency + 1);
    if (now !== undefined && this.badGap > 0 && now - this.last429At >= this.tuning.badGapForgetMs)
      this.badGap = Math.floor(this.badGap / 2);
    const floor = this.clampGap(Math.ceil(this.badGap * 1.25));
    let gap = s.gapMs > floor ? Math.max(floor, Math.floor(s.gapMs / 2)) : s.gapMs;
    if (gap > this.baseGap && gap < 250) gap = Math.max(this.baseGap, floor);
    if (concurrency === s.concurrency && gap === s.gapMs) return;
    this.emit(
      `${this.name}: ${this.tuning.cleanBoards} clean boards, concurrency ${s.concurrency} -> ${concurrency}, gap ${s.gapMs} -> ${gap} ms`,
    );
    s.concurrency = concurrency;
    s.gapMs = gap;
    this.applyLimits();
  }

  /**
   * Slow gaps walk back down on the clock as well as on clean requests: a host held at 8 s should not stay
   * there for the rest of the sweep because its boards are big and clean requests are few.
   */
  tick(now: number): void {
    this.dropLongRefusals(now);
    this.recoverGap(now);
    for (const host of [...this.probeBoard.keys()]) {
      const platform = this.probePlatform.get(host);
      if (!platform || !breakerFor(this.limiterFor(platform)).state(host).tripped) {
        this.probeBoard.delete(host);
        this.probePlatform.delete(host);
      }
    }
    for (const [host, h] of this.hosts) {
      // A pod whose board limit was halved by a 429 gets the lane's limit back after a quiet spell.
      if (h.limit > 0 && h.gap === 0 && now - h.last429 >= this.tuning.hostRecoverMs * 2) {
        h.limit = 0;
        this.emit(`${this.name}: ${host} quiet, board limit back to the lane's perHost`);
      }
      if (h.gap === 0 || now - h.lastGapAt < this.tuning.hostRecoverMs) continue;
      if (now - h.last429 < this.tuning.hostRecoverMs && h.last429 > -Infinity) continue;
      const before = h.gap;
      const half = Math.floor(before / 2);
      this.setHostGap(host, h, half < 250 ? 0 : half, now);
      this.emit(`${this.name}: ${host} quiet, host gap ${before} -> ${h.gap} ms`);
    }
  }

  /**
   * The lane-wide gap walks back down on the clock, not only on finished boards: a lane of one multi-hour board
   * (Microsoft, Apple) finishes no boards, so a gap a 429 storm doubled to 2 minutes stayed there for days. After a
   * quiet spell of `hostRecoverMs`, and at least five requests at the current gap, the gap halves toward its floor;
   * the 25% margin around a gap that drew a 429 fades after `badGapForgetMs` without one.
   */
  private recoverGap(now: number): void {
    const t = this.tuning;
    const s = this.settings;
    const quiet = now - this.lastDecrease;
    if (
      this.badGap > 0 &&
      quiet >= t.badGapForgetMs &&
      now - this.badGapForgotAt >= t.badGapForgetMs
    ) {
      this.badGapForgotAt = now;
      this.badGap = this.badGap < 500 ? 0 : Math.floor(this.badGap / 2);
    }
    const wait = Math.max(t.hostRecoverMs, 5 * s.gapMs);
    if (quiet < wait || now - this.gapRecoveredAt < wait) return;
    const floor = this.clampGap(Math.ceil(this.badGap * 1.25));
    if (s.gapMs <= floor) return;
    const before = s.gapMs;
    s.gapMs = Math.max(floor, Math.floor(before / 2));
    this.gapRecoveredAt = now;
    this.applyLimits();
    this.emit(
      `${this.name}: quiet ${Math.round(quiet / 60_000)} min, gap ${before} -> ${s.gapMs} ms`,
    );
  }

  /** Backoff before attempt `attempts` + 1: exponential, jittered by up to 25% either way. */
  deferDelay(attempts: number, random: () => number): number {
    const slot = Math.min(this.tuning.deferCapMs, this.tuning.deferBaseMs * 2 ** (attempts - 1));
    return slot * (0.75 + random() * 0.5);
  }

  /** Wait before busy retry `n` (1-based): 2 min doubling to a 15 min cap, jittered by up to 25%. */
  busyDelay(n: number, random: () => number): number {
    const slot = Math.min(this.tuning.busyCapMs, this.tuning.busyBaseMs * 2 ** (n - 1));
    return slot * (0.75 + random() * 0.5);
  }

  /** Drop pending/deferred boards whose host breaker is held longer than refusalWaitMs for this pass. */
  private dropLongRefusals(now: number): void {
    const keep = (source: SourceConfig): boolean => {
      const long = this.longRefusal(source);
      if (!long) return true;
      this.skipRefused(source, long.host, long.openMs, now);
      return false;
    };
    this.pending = this.pending.filter(keep);
    this.deferred = this.deferred.filter((d) => keep(d.source));
  }

  /** A board whose pod is full (its own limit) or in a gap hold-down with a board already running. */
  private blocked(source: SourceConfig): boolean {
    const g = boardGroup(source);
    if (!g) return false;
    let n = 0;
    for (const id of this.inFlight.keys()) if (this.groups.get(id) === g) n++;
    const h = this.hosts.get(g);
    if (n >= (h?.limit || this.settings.perHost)) return true;
    return !!h && h.gap > 0 && n >= 1;
  }

  /**
   * The next board to start: a ready deferral, else the next never-tried board, skipping boards whose pod is busy.
   * A board whose pod has nothing running wins over one whose pod already has work, so a lane with forty tenants
   * spreads over forty pods instead of stacking six boards on `wd1` and leaving the rest idle.
   */
  take(now: number): { source: SourceConfig; attempts: number } | undefined {
    const retry = this.pick(
      this.deferred,
      (d) => d.notBefore <= now && !this.blocked(d.source) && !this.heldByBreaker(d.source),
      (d) => d.source,
    );
    if (retry) {
      this.remember(retry.source);
      this.noteProbe(retry.source);
      return { source: retry.source, attempts: retry.attempts };
    }
    const source = this.pick(
      this.pending,
      (s) => !this.blocked(s) && !this.heldByBreaker(s),
      (s) => s,
    );
    if (!source) return undefined;
    this.remember(source);
    this.noteProbe(source);
    return { source, attempts: 0 };
  }

  /** When the board taken is the first for a tripped breaker, mark it as the single probe for that host. */
  private noteProbe(source: SourceConfig): void {
    const breaker = this.breakerOf(source);
    for (const host of this.candidateHosts(source)) {
      const state = breaker.state(host);
      if (state.tripped && state.openMs === 0 && !state.probing && !this.probeBoard.has(host)) {
        this.probeBoard.set(host, source.id);
        this.probePlatform.set(host, source.platform);
      }
    }
  }

  /**
   * Removes and returns the first candidate that may start, preferring one whose pod has no board running; undefined
   * when none may.
   */
  private pick<T>(
    list: T[],
    allowed: (item: T) => boolean,
    source: (item: T) => SourceConfig,
  ): T | undefined {
    const busy = new Set<string>();
    for (const id of this.inFlight.keys()) {
      const g = this.groups.get(id);
      if (g) busy.add(g);
    }
    let fallback = -1;
    let chosen = -1;
    for (const [index, item] of list.entries()) {
      if (!allowed(item)) continue;
      const g = boardGroup(source(item));
      if (!g || !busy.has(g)) {
        chosen = index;
        break;
      }
      if (fallback < 0) fallback = index;
    }
    const index = chosen >= 0 ? chosen : fallback;
    return index < 0 ? undefined : list.splice(index, 1)[0];
  }

  private remember(source: SourceConfig): void {
    const g = boardGroup(source);
    if (g) this.groups.set(source.id, g);
  }

  /** Per pod (a Workday wdN or Oracle pod): boards running, gap, board limit, 429s. */
  pods(): Record<string, { inFlight: number; gapMs: number; perHost: number; r429: number }> {
    const out: Record<string, { inFlight: number; gapMs: number; perHost: number; r429: number }> =
      {};
    const row = (g: string) => {
      const h = this.hosts.get(g);
      const existing = out[g];
      if (existing) return existing;
      const made = {
        inFlight: 0,
        gapMs: h?.gap ?? 0,
        perHost: h?.limit || this.settings.perHost,
        r429: h?.r429 ?? 0,
      };
      out[g] = made;
      return made;
    };
    for (const id of this.inFlight.keys()) {
      const g = this.groups.get(id);
      if (g) row(g).inFlight++;
    }
    for (const [g, h] of this.hosts) if (h.gap > 0 || h.r429 > 0) row(g);
    return out;
  }

  hasReady(now: number): boolean {
    return this.pending.length > 0 || this.deferred.some((d) => d.notBefore <= now);
  }

  get finished(): boolean {
    return !this.pending.length && !this.deferred.length && !this.inFlight.size;
  }

  note(error: string): void {
    this.errors = [error, ...this.errors].slice(0, 3);
  }

  /** Completions and requests in the last `windowMs`, per minute. */
  rates(now: number, startedAt: number, windowMs = 5 * 60_000) {
    const cut = now - windowMs;
    this.completions = this.completions.filter((t) => t >= cut);
    this.requestStamps = this.requestStamps.filter((t) => t >= cut);
    const minutes = Math.max(1 / 6, Math.min(windowMs, now - startedAt) / 60_000);
    return {
      boardsPerMin: this.completions.length / minutes,
      requestsPerMin: this.requestStamps.length / minutes,
    };
  }
}
