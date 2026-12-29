import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Outcome } from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";
import { classifyError, classifyOutcome, type Verdict } from "./classify.ts";
import {
  type BoardChoices,
  type BoardEntry,
  parseChoices,
  summarize,
  writeJsonFile,
} from "./freshness.ts";
import {
  Lane,
  type LearnedBreakers,
  type LearnedLane,
  learnedBreakersSchema,
  learnedLaneSchema,
  TUNING,
  type Tuning,
} from "./lane.ts";
import { DEFAULT_BUDGET, DEFAULT_GLOBAL, type Edit, type LaneDef, readEdits } from "./settings.ts";
import { bottleneckMessage, LaneTimings } from "./timing.ts";

/** What one board attempt cost, estimated from the run result. */
export interface Cost {
  rows: number;
  r2Puts: number;
}

/** Runs one board on its lane. Resolves with the run outcome, or throws. */
export type RunBoard = (
  source: SourceConfig,
  lane: Lane,
) => Promise<{ outcome: Outcome; cost: Cost }>;

export interface SweepPaths {
  control: string;
  status: string;
  events: string;
  learned: string;
  /** Catalogue age aggregates, for the app. */
  freshness: string;
  /** Every board with its last completed time, for the app's Boards window. */
  index: string;
  /** The owner's pinned and skipped boards. */
  boards: string;
  /** One line per finished pass. */
  passes: string;
  /** Hourly due counts per lane from a dry run, for the app. */
  plan: string;
}
export const sweepPaths = (dir: string, control?: string): SweepPaths => ({
  control: control ?? join(dir, "control.json"),
  status: join(dir, "status.json"),
  events: join(dir, "events.jsonl"),
  learned: join(dir, "learned.json"),
  freshness: join(dir, "freshness.json"),
  index: join(dir, "boards-index.json"),
  boards: join(dir, "boards.json"),
  passes: join(dir, "passes.jsonl"),
  plan: join(dir, "plan.json"),
});

export interface Timing {
  tickMs: number;
  controlMs: number;
  statusMs: number;
  /** Ingest pressure: pause starts this long when the API gave no Retry-After. */
  pressurePauseMs: number;
  /** Clean time before in-flight capacity grows back by one. */
  recoverMs: number;
  /** Smoothed ingest latency that counts as pressure. */
  latencySpikeMs: number;
  /** How often each lane's dominant time sink is named in an event. */
  bottleneckMs: number;
  /** How often learned limits are written. */
  learnedSaveMs: number;
  /** Learned limits older than this are ignored. */
  learnedMaxAgeMs: number;
  /** A tick gap longer than this means the process was frozen (system sleep, SIGSTOP). */
  sleptAfterMs: number;
  /** After a suspension, hold new starts this long so stale in-flight calls can settle. */
  wakeSettleMs: number;
  /** While a lane has nothing to do, look for boards that came due at most this often (one `GET /v1/sources`). */
  refillMs: number;
  /** After a failed refill, try again this soon. */
  refillRetryMs: number;
}
export const TIMING: Timing = {
  tickMs: 250,
  controlMs: 3000,
  statusMs: 5000,
  pressurePauseMs: 5000,
  recoverMs: 20_000,
  latencySpikeMs: 15_000,
  bottleneckMs: 5 * 60_000,
  learnedSaveMs: 60_000,
  learnedMaxAgeMs: 7 * 24 * 3_600_000,
  sleptAfterMs: 30_000,
  wakeSettleMs: 30_000,
  refillMs: 30 * 60_000,
  refillRetryMs: 5 * 60_000,
};

/** events.jsonl is moved aside past this size. */
export const EVENTS_MAX_BYTES = 5 * 1024 * 1024;

/** A board that failed for good, got stuck or stayed held is not queued again by a refill for this long. */
export const PARK_MS = 6 * 3_600_000;
/** A board completed this sweep is not queued again by a refill for this long (far under any staleness horizon). */
export const DONE_PARK_MS = 3_600_000;

/** What is due now, read again while the sweep runs. */
export interface Refill {
  /** Due boards by lane name, in work order (as `planSweep` returns them). */
  work: Map<string, SourceConfig[]>;
  /** Every configured board, from the same read: replaces the index the freshness files are written from. */
  index?: BoardEntry[];
}

export interface SweepOptions {
  lanes: LaneDef[];
  /** Due boards by lane name, in work order, at the start. */
  work: Map<string, SourceConfig[]>;
  /**
   * Reads what is due now. While any lane has run out of work the sweep calls it (at most every `refillMs`) and queues
   * the boards that came due, so a slow lane (Workday) never holds the fast ones to its pace. The sweep ends only when
   * every lane is idle and a refill made after that found nothing. Absent: the work is fixed and the sweep ends when
   * it is done.
   */
  refill?: () => Promise<Refill>;
  runBoard: RunBoard;
  paths: SweepPaths;
  /** Every configured board; the sweep keeps it current and writes the freshness files. Absent: no files. */
  index?: BoardEntry[];
  /** The staleness horizon of this pass, for the `dueNow` count in freshness.json. */
  staleHours?: number;
  tuning?: Tuning;
  timing?: Timing;
  now?: () => number;
  random?: () => number;
}

const round = (n: number) => Math.round(n * 10) / 10;
const minutes = (ms: number) =>
  ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;
const duration = (ms: number) =>
  ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)} h` : minutes(ms);
const boardName = (id: string) => id.slice(id.indexOf(":") + 1);

/** Slots a lane's boards hold: every board in flight, except long ones past the first (`LONG_BOARD_MS`). */
function slotsHeld(lane: Lane, now: number): number {
  let long = 0;
  for (const startedAt of lane.inFlight.values()) if (now - startedAt >= LONG_BOARD_MS) long++;
  return lane.inFlight.size - Math.max(0, long - 1);
}

/**
 * A board in flight this long is long. Beyond the first in its lane, a long board stops holding one of the lane's
 * slots (and the sweep's), so a few multi-hour boards cannot starve the thousands of small ones. Requests stay
 * paced: the per-host and lane limiters bound them, not the slot count.
 */
export const LONG_BOARD_MS = 20 * 60_000;
/** However many long boards a lane has, it never has more than this many times its concurrency in flight. */
const LONG_BOARD_LANE_FACTOR = 2;

/** The in-process adaptive controller: lanes, deferral, global guard, cost meter, control file, status. */
export class Sweep {
  readonly lanes: Lane[];
  readonly events: string[] = [];
  readonly startedAt: number;
  private opts: SweepOptions;
  private tuning: Tuning;
  private timing: Timing;
  private now: () => number;
  private random: () => number;
  private global = { ...DEFAULT_GLOBAL };
  private budget = { ...DEFAULT_BUDGET };
  /** In-flight capacity after the D1 guard: shrinks on pressure, grows back one at a time. */
  private capacity: number;
  private startsPausedUntil = 0;
  /** New starts held after a suspension/sleep, separate from ingest-pressure pauses. */
  private wakeSettleUntil = 0;
  /** When the last suspension was detected: requests started before it have sleep-inflated latency. */
  private suspendedAt = 0;
  private lastPressure = 0;
  private lastRecover = 0;
  private latency = 0;
  private stopping = false;
  private budgetHeld = false;
  private budgetMarks = new Set<number>();
  private rows = 0;
  private r2Puts = 0;
  private lastControl = "";
  private lastErrorLog = "";
  /** Boards another run holds (409 busy): when the first 409 came and how many retries since. */
  private held = new Map<string, { since: number; n: number }>();
  private laneTimings = new Map<string, LaneTimings>();
  private lastBottleneckAt = 0;
  private lastStatusAt = 0;
  private lastControlAt = 0;
  private lastTickAt = 0;
  /** Boards in flight when the process was suspended: their next failure costs no attempt. */
  private interrupted = new Set<string>();
  private lastLearnedAt = 0;
  private reportingFailed = false;
  private entries = new Map<string, BoardEntry>();
  private lastBoardsText = "";
  private freshnessDirty = false;
  private lastIndexAt = 0;
  private learnedFile: Record<string, LearnedLane> = {};
  private learnedBreakers: LearnedBreakers = {};
  private eventsWritten = 0;
  private choices: BoardChoices = { pinned: new Set(), skipped: new Set() };
  private refilling = false;
  /** The last refill: when it started, how many boards it queued, and whether it failed. */
  private lastRefill: { at: number; added: number; failed: boolean } | undefined;
  /** When every lane last became idle; 0 while some lane has work. */
  private idleSince = 0;
  private resolveDone?: (reason: "finished" | "stopped") => void;
  private timer?: ReturnType<typeof setInterval>;
  private state: "running" | "draining" | "finished" | "stopped" = "running";

  constructor(opts: SweepOptions) {
    this.opts = opts;
    this.tuning = opts.tuning ?? TUNING;
    this.timing = opts.timing ?? TIMING;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.startedAt = this.now();
    this.lastTickAt = this.startedAt;
    this.capacity = this.global.maxInFlight;
    this.lanes = opts.lanes.map(
      (def) => new Lane(def, opts.work.get(def.name) ?? [], this.tuning, (m) => this.event(m)),
    );
    for (const e of opts.index ?? []) this.entries.set(e.source, e);
  }

  event(message: string, level: "info" | "warn" = "info"): void {
    const line = JSON.stringify({ t: new Date(this.now()).toISOString(), level, message });
    this.events.push(line);
    if (this.events.length > 200) this.events.shift();
    try {
      const file = this.opts.paths.events;
      mkdirSync(dirname(file), { recursive: true });
      // A sweep can run for weeks: past the cap the log moves to `.1` (replacing the older one) and starts over.
      if (
        ++this.eventsWritten % 100 === 1 &&
        existsSync(file) &&
        statSync(file).size > EVENTS_MAX_BYTES
      )
        renameSync(file, `${file}.1`);
      appendFileSync(file, `${line}\n`);
    } catch (error) {
      this.reportingError(error);
    }
  }

  /** Observe one ingest API response: a 503 or a latency spike shrinks capacity and pauses starts. */
  observeApi(status: number, latencyMs: number, retryAfterMs?: number, startedAt?: number): void {
    const now = this.now();
    this.noteSuspension(now);
    const stale = startedAt !== undefined && startedAt < this.suspendedAt;
    if (!stale)
      this.latency = this.latency === 0 ? latencyMs : this.latency * 0.8 + latencyMs * 0.2;
    const hot = status === 503 || status === 429 || status === 502 || status === 504;
    if (!hot && (stale || this.latency < this.timing.latencySpikeMs)) return;
    this.lastPressure = now;
    if (now < this.startsPausedUntil) return;
    const pause = retryAfterMs ?? this.timing.pressurePauseMs;
    this.startsPausedUntil = now + Math.min(pause, 5 * 60_000);
    const before = this.capacity;
    this.capacity = Math.max(2, Math.floor(this.capacity / 2));
    this.event(
      `ingest pressure (${hot ? `HTTP ${status}` : `latency ${Math.round(this.latency)} ms`}): in-flight cap ${before} -> ${this.capacity}, new starts paused ${minutes(pause)}`,
      "warn",
    );
  }

  /** Runs until every lane is done, or a stop drains it. */
  run(): Promise<"finished" | "stopped"> {
    this.event(`sweep started: ${this.lanes.map((l) => `${l.name} ${l.due}`).join(", ")}`);
    this.loadLearned();
    this.readControl(true);
    this.readBoards(true);
    this.freshnessDirty = true;
    this.writeIndex(true);
    return new Promise((resolve) => {
      this.resolveDone = resolve;
      this.timer = setInterval(() => this.tick(), this.timing.tickMs);
      this.tick();
    });
  }

  /** Ask for a graceful drain, as `tallo sweep stop` or a signal does. */
  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.state = "draining";
    this.event(`stop requested: draining ${this.inFlight()} in-flight boards, starting no more`);
  }

  inFlight(): number {
    return this.lanes.reduce((n, l) => n + l.inFlight.size, 0);
  }

  /** Board ids currently in flight, so a forced exit can release their runs. */
  inFlightIds(): string[] {
    return this.lanes.flatMap((l) => [...l.inFlight.keys()]);
  }

  /**
   * A tick gap over `sleptAfterMs` means the process was frozen (Mac sleep, SIGSTOP). The calls in flight
   * during that gap failed because of the freeze, not the board: mark them so their retry costs no attempt,
   * and hold new starts briefly while stale requests settle.
   */
  private noteSuspension(now: number): void {
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap <= this.timing.sleptAfterMs) return;
    const inFlight = this.inFlight();
    for (const lane of this.lanes) for (const id of lane.inFlight.keys()) this.interrupted.add(id);
    this.wakeSettleUntil = Math.max(this.wakeSettleUntil, now + this.timing.wakeSettleMs);
    this.suspendedAt = now;
    this.latency = 0;
    this.event(
      `process was suspended for ${duration(gap)}: holding new starts ${minutes(this.timing.wakeSettleMs)}; ${inFlight} board${inFlight === 1 ? "" : "s"} in flight will be retried without counting an attempt`,
      "warn",
    );
  }

  private tick(): void {
    const now = this.now();
    this.noteSuspension(now);
    if (now - this.lastControlAt >= this.timing.controlMs) {
      this.readControl();
      this.readBoards();
    }
    this.checkBudget();
    if (
      this.capacity < this.global.maxInFlight &&
      now - this.lastPressure >= this.timing.recoverMs &&
      now - this.lastRecover >= this.timing.recoverMs
    ) {
      this.lastRecover = now;
      this.capacity++;
      this.event(`ingest recovered: in-flight cap -> ${this.capacity}`);
    }
    if (this.capacity > this.global.maxInFlight) this.capacity = this.global.maxInFlight;
    for (const lane of this.lanes) lane.tick(now);
    this.pump();
    this.reportBottlenecks(now);
    const idle = this.lanes.every((l) => !l.settings.enabled || l.finished);
    if (!idle) this.idleSince = 0;
    else if (!this.idleSince) this.idleSince = now;
    this.maybeRefill(now);
    const over = this.stopping ? this.inFlight() === 0 : idle && this.nothingMoreDue();
    if (now - this.lastStatusAt >= this.timing.statusMs || over) this.writeStatus();
    if (now - this.lastLearnedAt >= this.timing.learnedSaveMs || over) this.saveLearned();
    if (over) {
      if (this.timer) clearInterval(this.timer);
      this.state = this.stopping ? "stopped" : "finished";
      this.event(this.stopping ? "sweep stopped (drained)" : "sweep finished");
      this.writeStatus();
      this.writeIndex(true);
      this.recordPass();
      this.resolveDone?.(this.stopping ? "stopped" : "finished");
    }
  }

  /**
   * Start boards while there is room, one per lane per round so no lane starves another. Each round goes to the
   * least-served lanes first (fewest in flight for their concurrency): in a fixed order the first lanes would take
   * every slot a finished board frees, and a lane further down would get none once the sweep is full.
   */
  private pump(): void {
    const now = this.now();
    if (
      this.stopping ||
      this.global.paused ||
      this.budgetHeld ||
      now < Math.max(this.startsPausedUntil, this.wakeSettleUntil)
    )
      return;
    const share = (lane: Lane) => slotsHeld(lane, now) / Math.max(1, lane.settings.concurrency);
    for (let started = true; started; ) {
      started = false;
      for (const lane of [...this.lanes].sort((a, b) => share(a) - share(b))) {
        const s = lane.settings;
        if (this.lanes.reduce((n, l) => n + slotsHeld(l, now), 0) >= this.capacity) return;
        if (!s.enabled || s.paused || now < lane.cooldownUntil) continue;
        if (slotsHeld(lane, now) >= s.concurrency) continue;
        if (lane.inFlight.size >= LONG_BOARD_LANE_FACTOR * s.concurrency) continue;
        const next = lane.take(now);
        if (!next) continue;
        this.start(lane, next.source, next.attempts);
        started = true;
      }
    }
  }

  /** True when no more work can come: there is no refill, or one made since every lane went idle found nothing. */
  private nothingMoreDue(): boolean {
    if (!this.opts.refill || this.budgetHeld) return true;
    if (!this.lanes.some((l) => l.settings.enabled && !l.settings.paused)) return true;
    if (this.refilling || !this.lastRefill) return false;
    return (
      this.lastRefill.at >= this.idleSince &&
      (this.lastRefill.added === 0 || this.lastRefill.failed)
    );
  }

  /**
   * Top up idle lanes with boards that came due. Only while a lane that may run has nothing to do (a busy lane
   * reaches its new boards at the next refill anyway), at most every `refillMs`, and at once when every lane has
   * gone idle, to decide whether the sweep is over. Never while stopping, paused or held by the budget.
   */
  private maybeRefill(now: number): void {
    if (
      !this.opts.refill ||
      this.refilling ||
      this.stopping ||
      this.global.paused ||
      this.budgetHeld
    )
      return;
    const idleLane = this.lanes.some((l) => l.settings.enabled && !l.settings.paused && l.finished);
    if (!idleLane) return;
    const last = this.lastRefill;
    const settle = this.idleSince > 0 && (!last || last.at < this.idleSince);
    const wait = last?.failed ? this.timing.refillRetryMs : this.timing.refillMs;
    if (!settle && now - (last?.at ?? this.startedAt) < wait) return;
    void this.refillNow(now);
  }

  private async refillNow(at: number): Promise<void> {
    const refill = this.opts.refill;
    if (!refill) return;
    this.refilling = true;
    try {
      const { work, index } = await refill();
      const now = this.now();
      const added: string[] = [];
      let total = 0;
      for (const lane of this.lanes) {
        const boards = (work.get(lane.name) ?? []).filter((s) => !this.choices.skipped.has(s.id));
        const n = lane.add(boards, now, this.choices.pinned);
        if (n) added.push(`${lane.name} ${n}`);
        total += n;
      }
      if (index) {
        this.entries = new Map(index.map((e) => [e.source, e]));
        for (const e of this.entries.values()) {
          e.pinned = this.choices.pinned.has(e.source);
          e.skipped = this.choices.skipped.has(e.source);
        }
        this.freshnessDirty = true;
      }
      this.lastRefill = { at, added: total, failed: false };
      if (total)
        this.event(
          `refill: ${total} board${total === 1 ? "" : "s"} came due (${added.join(", ")})`,
        );
    } catch (error) {
      this.lastRefill = { at, added: 0, failed: true };
      this.event(
        `refill failed, trying again in ${minutes(this.timing.refillRetryMs)}: ${String(error)}`,
        "warn",
      );
    } finally {
      this.refilling = false;
    }
  }

  /** Start each lane from what earlier sweeps learned, unless that is older than the cap. */
  private loadLearned(): void {
    const now = this.now();
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.opts.paths.learned, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.event(`Cannot read learned state: ${String(error)}`, "warn");
      return;
    }
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const lanes = record?.lanes as Record<string, unknown> | undefined;
    if (!lanes || typeof lanes !== "object" || Array.isArray(lanes)) {
      this.event("Invalid learned state ignored", "warn");
    } else {
      for (const lane of this.lanes) {
        if (lanes[lane.name] === undefined) continue;
        const parsed = learnedLaneSchema.safeParse(lanes[lane.name]);
        if (!parsed.success || parsed.data.at > now) {
          this.event(`${lane.name}: invalid learned state ignored`, "warn");
          continue;
        }
        const l = parsed.data;
        if (now - l.at > this.timing.learnedMaxAgeMs) continue;
        this.learnedFile[lane.name] = l;
        lane.applyLearned(l, now);
        this.event(
          `${lane.name}: starting from learned perHost ${lane.settings.perHost}, gap ${lane.settings.gapMs} ms`,
        );
      }
    }
    this.restoreLearnedBreakers(record?.breakers, now);
  }

  /** Load persisted breakers and hold their boards before the first pump; absent or invalid is tolerated. */
  private restoreLearnedBreakers(raw: unknown, now: number): void {
    if (raw === undefined) return;
    const parsed = learnedBreakersSchema.safeParse(raw);
    if (!parsed.success) {
      this.event("learned breakers ignored: invalid", "warn");
      return;
    }
    this.learnedBreakers = parsed.data;
    for (const lane of this.lanes) {
      for (const [platform, hosts] of Object.entries(parsed.data)) {
        if (!lane.platforms.includes(platform)) continue;
        lane.restoreBreakers(platform, hosts, now);
      }
    }
  }

  /** Write what the lanes learned; a lane that did not run keeps its earlier entry. */
  private saveLearned(): void {
    const now = this.now();
    this.lastLearnedAt = now;
    for (const lane of this.lanes) {
      const snap = lane.snapshot(now);
      if (snap) this.learnedFile[lane.name] = snap;
      for (const [platform, hosts] of Object.entries(lane.breakerSnapshots()))
        this.learnedBreakers[platform] = hosts;
    }
    try {
      mkdirSync(dirname(this.opts.paths.learned), { recursive: true });
      const tmp = `${this.opts.paths.learned}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify(
          { savedAt: now, lanes: this.learnedFile, breakers: this.learnedBreakers },
          null,
          2,
        ),
      );
      renameSync(tmp, this.opts.paths.learned);
    } catch (error) {
      this.reportingError(error);
    }
  }

  private start(lane: Lane, source: SourceConfig, attempts: number): void {
    const startedAt = this.now();
    const r429Before = lane.r429;
    lane.inFlight.set(source.id, startedAt);
    this.opts.runBoard(source, lane).then(
      ({ outcome, cost }) => {
        this.rows += cost.rows;
        this.r2Puts += cost.r2Puts;
        this.timingsOf(lane.name).record(outcome.timings, this.now() - startedAt);
        this.finish(lane, source, attempts, classifyOutcome(outcome), lane.r429 === r429Before);
      },
      (error) => this.finish(lane, source, attempts, classifyError(error), false),
    );
  }

  private finish(
    lane: Lane,
    source: SourceConfig,
    attempts: number,
    verdict: Verdict,
    clean: boolean,
  ): void {
    const now = this.now();
    this.noteSuspension(now);
    const interrupted = this.interrupted.delete(source.id);
    lane.inFlight.delete(source.id);
    lane.boardFinished(source);
    const name = boardName(source.id);
    if (verdict.kind === "refused") {
      this.held.delete(source.id);
      lane.note(`${name}: ${verdict.reason}`);
      if (verdict.retryAfterMs > this.tuning.refusalWaitMs) {
        lane.skipRefused(source, verdict.host, verdict.retryAfterMs, now);
      } else {
        lane.deferred.push({
          source,
          attempts,
          notBefore: Math.max(
            now + verdict.retryAfterMs,
            this.startsPausedUntil,
            this.wakeSettleUntil,
          ),
          reason: verdict.reason,
        });
        this.event(
          `${lane.name}: ${name} host refusing, deferred ${minutes(verdict.retryAfterMs)} (${verdict.reason})`,
        );
      }
      this.checkBudget();
      this.pump();
      return;
    }
    if (verdict.kind === "retryable") {
      if (interrupted) {
        this.retryInterrupted(lane, source, attempts, verdict, now, "interrupted by sleep");
        return;
      }
      // A lapsed run (lease reaped) is not another run's hold: retry on the normal schedule, counting the
      // attempt so a server that keeps answering this way cannot loop the board. One lapsed by sleep is
      // `interrupted` above and costs nothing.
      if (verdict.busy) {
        this.deferBusy(lane, source, attempts, verdict, now);
        this.checkBudget();
        this.pump();
        return;
      }
      if (this.global.paused) {
        this.retryInterrupted(lane, source, attempts, verdict, now, "interrupted by pause");
        return;
      }
      // A run that yielded at its time limit after applying postings continues in another run without spending an
      // attempt; requeue it at once so it resumes as soon as its lane has a slot. Every continuation applied
      // postings, which no longer diff as changed, so the chain shrinks and ends.
      if (verdict.continuous && verdict.retryAfterMs === undefined) {
        this.held.delete(source.id);
        lane.deferred.push({ source, attempts, notBefore: now, reason: verdict.reason });
        this.checkBudget();
        this.pump();
        return;
      }
    }
    this.held.delete(source.id);
    if (verdict.kind === "ok") {
      this.mark(source.id, "complete", new Date(now).toISOString());
      // A refill read before this completion landed still lists the board as due.
      lane.park(source.id, now + DONE_PARK_MS);
      lane.done++;
      lane.completions.push(now);
      if (clean) lane.onClean(now);
    } else if (verdict.kind === "permanent") {
      this.mark(source.id, "failed");
      lane.park(source.id, now + PARK_MS);
      lane.failedPermanent++;
      lane.note(`${name}: ${verdict.reason}`);
      this.event(`${lane.name}: ${name} failed:permanent (${verdict.reason})`, "warn");
    } else {
      const tried = attempts + 1;
      lane.note(`${name}: ${verdict.reason}`);
      if (tried >= this.tuning.maxAttempts) {
        this.held.delete(source.id);
        this.mark(source.id, "failed");
        lane.park(source.id, now + PARK_MS);
        lane.stuck++;
        this.event(
          `${lane.name}: ${name} stuck after ${tried} attempts (${verdict.reason})`,
          "warn",
        );
      } else {
        const wait = Math.max(lane.deferDelay(tried, this.random), verdict.retryAfterMs ?? 0);
        lane.deferred.push({
          source,
          attempts: tried,
          notBefore: now + wait,
          reason: verdict.reason,
        });
        this.event(`${lane.name}: ${name} deferred ${minutes(wait)} (${verdict.reason})`);
      }
    }
    this.checkBudget();
    this.pump();
  }

  /** Requeue a board whose run was cut short (sleep, pause, lapsed lease) without spending an attempt. */
  private retryInterrupted(
    lane: Lane,
    source: SourceConfig,
    attempts: number,
    verdict: Extract<Verdict, { kind: "retryable" }>,
    now: number,
    why: string,
  ): void {
    this.held.delete(source.id);
    lane.deferred.push({
      source,
      attempts,
      notBefore: Math.max(
        now,
        this.startsPausedUntil,
        this.wakeSettleUntil,
        now + (verdict.retryAfterMs ?? 0),
      ),
      reason: verdict.reason,
    });
    this.event(`${lane.name}: ${boardName(source.id)} ${why}, retrying (${verdict.reason})`);
    this.checkBudget();
    this.pump();
  }

  /**
   * A 409 means another run holds the board. It is not a failed attempt: retry on a slow backoff for
   * `busyMaxMs`, long enough for a dead holder's lease to lapse (30 silent minutes) or the canary to finish. A holder
   * still renewing its lease after that is collecting the board itself, so this pass leaves it.
   */
  private deferBusy(
    lane: Lane,
    source: SourceConfig,
    attempts: number,
    verdict: Extract<Verdict, { kind: "retryable" }>,
    now: number,
  ): void {
    const name = boardName(source.id);
    const first = !this.held.has(source.id);
    const held = this.held.get(source.id) ?? { since: now, n: 0 };
    this.held.set(source.id, held);
    lane.note(`${name}: ${verdict.reason}`);
    const left = held.since + this.tuning.busyMaxMs - now;
    if (left <= 0) {
      this.held.delete(source.id);
      lane.park(source.id, now + PARK_MS);
      lane.stuck++;
      this.event(
        `${lane.name}: ${name} stuck (held by another run for over ${minutes(this.tuning.busyMaxMs)})`,
        "warn",
      );
      return;
    }
    if (first)
      this.event(`${lane.name}: ${name} held by another run, will retry until it ages out`);
    held.n++;
    const wait = Math.min(
      Math.max(lane.busyDelay(held.n, this.random), verdict.retryAfterMs ?? 0),
      left,
    );
    lane.deferred.push({ source, attempts, notBefore: now + wait, reason: verdict.reason });
  }

  private timingsOf(lane: string): LaneTimings {
    const known = this.laneTimings.get(lane);
    if (known) return known;
    const fresh = new LaneTimings();
    this.laneTimings.set(lane, fresh);
    return fresh;
  }

  /** Every bottleneckMs, name what dominated each lane's boards finished since the last report. */
  private reportBottlenecks(now: number): void {
    if (now - this.lastBottleneckAt < this.timing.bottleneckMs) return;
    this.lastBottleneckAt = now;
    for (const lane of this.lanes) {
      const w = this.laneTimings.get(lane.name)?.takeWindow();
      if (w)
        this.event(bottleneckMessage(lane.name, w.top, w.shares, lane.settings.perHost, w.phases));
    }
  }

  private checkBudget(): void {
    const used = this.rows / this.budget.maxRowsWritten;
    for (const mark of [0.5, 0.8]) {
      if (used >= mark && !this.budgetMarks.has(mark)) {
        this.budgetMarks.add(mark);
        this.event(
          `budget ${mark * 100}% used (${Math.round(this.rows)} of ${this.budget.maxRowsWritten} rows)`,
          "warn",
        );
      }
    }
    if (used >= 1 && !this.budgetHeld) {
      this.budgetHeld = true;
      this.event(
        `budget reached (${Math.round(this.rows)} estimated rows written): all lanes paused. Owner: raise budget.maxRowsWritten to continue, or stop`,
        "warn",
      );
    } else if (used < 1 && this.budgetHeld) {
      this.budgetHeld = false;
      this.event("budget raised: lanes resume");
    }
  }

  /** Apply the control file. Only values that changed in the file since the last read are applied. */
  private readControl(first = false): void {
    this.lastControlAt = this.now();
    let text: string;
    try {
      text = readFileSync(this.opts.paths.control, "utf8");
    } catch {
      return;
    }
    if (text === this.lastControl) return;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      if (this.lastErrorLog !== text) this.event("control.json is not valid JSON: ignored", "warn");
      this.lastErrorLog = text;
      return;
    }
    const names = this.lanes.map((l) => l.name);
    const previous = this.lastControl ? safeParse(this.lastControl) : undefined;
    const before = this.lastControl ? readEdits(previous, names).edits : [];
    const stampsBefore = stampsOf(previous);
    const stampsNow = stampsOf(raw);
    this.lastControl = text;
    const { edits, errors } = readEdits(raw, names);
    for (const message of errors) this.event(`control ignored: ${message}`, "warn");
    for (const edit of edits) {
      const prior = before.find(
        (b) => b.scope === edit.scope && b.lane === edit.lane && b.key === edit.key,
      );
      // `tallo sweep set` stamps what it writes, so an edit is applied even when the value in the file is
      // the same as before but the lane has moved on since (AIMD lowered it).
      const path = editPath(edit);
      if (prior?.value === edit.value && stampsBefore[path] === stampsNow[path]) continue;
      // The first read of a fresh sweep applies everything except a stale stop.
      if (first && edit.scope === "global" && edit.key === "stop") continue;
      this.apply(edit);
    }
  }

  private apply(edit: Edit): void {
    const where = edit.scope === "lane" ? edit.lane : edit.scope;
    if (edit.scope === "global") {
      if (edit.key === "stop") return void (edit.value && this.stop());
      const key = edit.key as "maxInFlight" | "paused";
      const old = this.global[key];
      Object.assign(this.global, { [key]: edit.value });
      // A raised limit opens at once; the D1 guard still shrinks it on pressure.
      if (key === "maxInFlight") this.capacity = edit.value as number;
      this.event(`control: global.${key} ${old} -> ${edit.value}`);
    } else if (edit.scope === "budget") {
      this.event(`control: budget.maxRowsWritten ${this.budget.maxRowsWritten} -> ${edit.value}`);
      this.budget.maxRowsWritten = edit.value as number;
      this.budgetMarks.clear();
    } else {
      const lane = this.lanes.find((l) => l.name === edit.lane);
      if (!lane) return;
      const key = edit.key as keyof Lane["settings"];
      const old = lane.settings[key];
      if (key === "concurrency") lane.setConcurrency(edit.value as number);
      else if (key === "ceiling") lane.setCeiling(edit.value as number);
      else if (key === "gapMs") lane.setGap(edit.value as number);
      else if (key === "perHost") lane.setPerHost(edit.value as number);
      else if (key === "perHostCeiling") lane.setPerHostCeiling(edit.value as number);
      else Object.assign(lane.settings, { [key]: edit.value });
      this.event(`control: ${where}.${key} ${old} -> ${lane.settings[key]}`);
    }
  }

  status() {
    const now = this.now();
    const elapsedMs = now - this.startedAt;
    const lanes = Object.fromEntries(
      this.lanes.map((l) => {
        const s = l.settings;
        const rate = l.rates(now, this.startedAt);
        const left = l.pending.length + l.deferred.length + l.inFlight.size;
        const next = l.deferred.reduce<number | null>(
          (min, d) => (min === null || d.notBefore < min ? d.notBefore : min),
          null,
        );
        const slowdown = l.hostSlowdown();
        const laneState = !s.enabled
          ? "disabled"
          : l.finished
            ? "done"
            : s.paused || this.global.paused
              ? "paused"
              : this.budgetHeld
                ? "budget-hold"
                : now < l.cooldownUntil
                  ? "cooling"
                  : !l.inFlight.size && (!l.hasReady(now) || l.readyHeldByRefusal(now))
                    ? "waiting"
                    : "running";
        return [
          l.name,
          {
            state: laneState,
            due: l.due,
            done: l.done,
            pending: l.pending.length,
            failedPermanent: l.failedPermanent,
            stuck: l.stuck,
            refused: l.refused,
            deferred: l.deferred.length,
            nextRetryAt: next === null ? null : new Date(next).toISOString(),
            inFlight: [...l.inFlight].map(([id, at]) => ({
              id,
              runningSec: Math.round((now - at) / 1000),
            })),
            requests: l.requests,
            r429: l.r429,
            concurrency: s.concurrency,
            ceiling: s.ceiling,
            perHost: s.perHost,
            perHostCeiling: s.perHostCeiling,
            perHostWhy: l.perHostWhy,
            learned: l.learned,
            gapMs: s.gapMs,
            gapFloorMs: s.floorMs ?? s.gapMs,
            pods: l.pods(),
            hostsSlowed: slowdown.slowed,
            worstHostGapMs: slowdown.worstGapMs,
            boardsPerMin: round(rate.boardsPerMin),
            requestsPerMin: round(rate.requestsPerMin),
            etaMin: rate.boardsPerMin > 0 && left > 0 ? Math.round(left / rate.boardsPerMin) : null,
            errors: l.errors,
            timings: this.timingsOf(l.name).summary(),
          },
        ];
      }),
    );
    const rowsPerMin = elapsedMs > 0 ? (this.rows / elapsedMs) * 60_000 : 0;
    return {
      updatedAt: new Date(now).toISOString(),
      startedAt: new Date(this.startedAt).toISOString(),
      elapsedSec: Math.round(elapsedMs / 1000),
      pid: process.pid,
      state: this.state === "running" && this.global.paused ? "paused" : this.state,
      global: {
        inFlight: this.inFlight(),
        maxInFlight: this.global.maxInFlight,
        capacity: this.capacity,
        paused: this.global.paused,
        stop: this.stopping,
        startsPausedUntil:
          now < Math.max(this.startsPausedUntil, this.wakeSettleUntil)
            ? new Date(Math.max(this.startsPausedUntil, this.wakeSettleUntil)).toISOString()
            : null,
        ingestLatencyMs: Math.round(this.latency),
      },
      refill: this.lastRefill
        ? {
            lastAt: new Date(this.lastRefill.at).toISOString(),
            added: this.lastRefill.added,
            failed: this.lastRefill.failed,
          }
        : null,
      cost: {
        rowsWritten: Math.round(this.rows),
        r2Puts: this.r2Puts,
        rowsPerMin: Math.round(rowsPerMin),
        budget: this.budget.maxRowsWritten,
        budgetUsedPct: round((this.rows / this.budget.maxRowsWritten) * 100),
        budgetHeld: this.budgetHeld,
      },
      lanes,
    };
  }

  private reportingError(error: unknown): void {
    if (this.reportingFailed) return;
    this.reportingFailed = true;
    console.error(`Sweep persistence failed; inspect disk access: ${String(error)}`);
  }

  /** Record a board's result in the index; `completedAt` only when it completed. */
  private mark(id: string, status: string, completedAt?: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.status = status;
    if (completedAt) entry.lastCompletedAt = completedAt;
    this.freshnessDirty = true;
  }

  /** The owner's pinned and skipped boards, re-read with the control file. A bad file is reported once and ignored. */
  private readBoards(first = false): void {
    let text: string;
    try {
      text = readFileSync(this.opts.paths.boards, "utf8");
    } catch {
      return;
    }
    if (text === this.lastBoardsText) return;
    this.lastBoardsText = text;
    let next: BoardChoices;
    try {
      next = parseChoices(text);
    } catch (error) {
      this.event(`boards.json ignored: ${String(error)}`, "warn");
      return;
    }
    // The first read matches what planSweep already applied.
    this.applyChoices(next, first);
  }

  private applyChoices(next: BoardChoices, quiet: boolean): void {
    this.choices = next;
    let skippedNow = 0;
    for (const lane of this.lanes) {
      const before = lane.pending.length + lane.deferred.length;
      lane.pending = lane.pending.filter((s) => !next.skipped.has(s.id));
      lane.deferred = lane.deferred.filter((d) => !next.skipped.has(d.source.id));
      const removed = before - lane.pending.length - lane.deferred.length;
      lane.due -= removed;
      skippedNow += removed;
      lane.pending = [
        ...lane.pending.filter((s) => next.pinned.has(s.id)),
        ...lane.pending.filter((s) => !next.pinned.has(s.id)),
      ];
    }
    for (const e of this.entries.values()) {
      e.pinned = next.pinned.has(e.source);
      e.skipped = next.skipped.has(e.source);
    }
    this.freshnessDirty = true;
    if (!quiet || skippedNow > 0)
      this.event(
        `boards.json: ${next.pinned.size} pinned, ${next.skipped.size} skipped${skippedNow ? `, ${skippedNow} dropped from this pass` : ""}`,
      );
  }

  /** `freshness.json` when something changed (cheap), `boards-index.json` at most once a minute or when forced. */
  private writeIndex(force = false): void {
    if (!this.entries.size) return;
    const now = this.now();
    try {
      const list = [...this.entries.values()];
      if (this.freshnessDirty || force) {
        writeJsonFile(this.opts.paths.freshness, summarize(list, now, this.opts.staleHours));
        this.freshnessDirty = false;
      }
      if (force || now - this.lastIndexAt >= 60_000) {
        writeJsonFile(this.opts.paths.index, list);
        this.lastIndexAt = now;
      }
    } catch (error) {
      this.reportingError(error);
    }
  }

  /** One line per pass that had work, so the app can say how long the last one took and how big it was. */
  private recordPass(): void {
    const sum = (key: "done" | "failedPermanent" | "stuck" | "refused") =>
      this.lanes.reduce((n, l) => n + l[key], 0);
    const line = {
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: new Date(this.now()).toISOString(),
      reason: this.stopping ? "stopped" : "finished",
      due: this.lanes.reduce((n, l) => n + l.due, 0),
      done: sum("done"),
      failed: sum("failedPermanent"),
      stuck: sum("stuck"),
      refused: sum("refused"),
      rowsWritten: Math.round(this.rows),
    };
    // A pass with nothing due says nothing about how long a pass takes.
    if (line.due === 0) return;
    try {
      mkdirSync(dirname(this.opts.paths.passes), { recursive: true });
      appendFileSync(this.opts.paths.passes, `${JSON.stringify(line)}\n`);
    } catch (error) {
      this.reportingError(error);
    }
  }

  private writeStatus(): void {
    this.lastStatusAt = this.now();
    this.writeIndex();
    try {
      mkdirSync(dirname(this.opts.paths.status), { recursive: true });
      const tmp = `${this.opts.paths.status}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.status(), null, 2));
      renameSync(tmp, this.opts.paths.status);
    } catch (error) {
      this.reportingError(error);
    }
  }
}

export type SweepStatus = ReturnType<Sweep["status"]>;

/** The path of an edit in the control file, e.g. `lanes.ashby.concurrency`. */
export const editPath = (e: Edit) =>
  e.scope === "lane" ? `lanes.${e.lane}.${e.key}` : `${e.scope}.${e.key}`;

function stampsOf(raw: unknown): Record<string, unknown> {
  const stamps = (raw as { _stamps?: unknown } | undefined)?._stamps;
  return stamps && typeof stamps === "object" ? (stamps as Record<string, unknown>) : {};
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
