import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SourceConfig } from "@tallo/contracts";
import { isDeadOrRetiring, type SourceState } from "../due.ts";
import type { LaneDef } from "./settings.ts";

/**
 * How old each board's last complete listing is: the numbers the menu-bar app shows as "the whole catalogue was last
 * completed N ago". Tallo hides a board's postings after 14 days without a complete listing, so the buckets stop at
 * 10 and 14 days. Built from the board states a pass already fetches, so it costs no extra query.
 */

const DAY = 86_400_000;
/** Upper edges in days; a board older than the last edge is `d14plus`, one never completed is `never`. */
const EDGES = [
  ["lt1d", 1],
  ["d1to3", 3],
  ["d3to7", 7],
  ["d7to10", 10],
  ["d10to14", 14],
] as const;

export type Buckets = Record<(typeof EDGES)[number][0] | "d14plus" | "never", number>;

/** One configured board, as `boards-index.json` lists it. */
export interface BoardEntry {
  source: string;
  lane: string | null;
  lastCompletedAt: string | null;
  status: string | null;
  pinned: boolean;
  skipped: boolean;
  /** Marked dead by the server: listed, never counted. */
  dead: boolean;
}

export interface LaneFreshness {
  total: number;
  oldestCompletedAt: string | null;
  buckets: Buckets;
}

export interface Freshness extends LaneFreshness {
  updatedAt: string;
  medianCompletedAt: string | null;
  /**
   * Boards a pass started now would consider: never completed, or completed more than `staleHours` ago. An upper
   * bound: the pass also skips recently empty boards, which the index does not record.
   */
  dueNow: number;
  staleHours: number;
  /** Boards left out of the numbers above: skipped by the owner, dead, or on a platform no lane collects. */
  skipped: number;
  dead: number;
  unlaned: number;
  lanes: Record<string, LaneFreshness>;
}

/** The owner's per-board choices, `boards.json`. */
export interface BoardChoices {
  pinned: Set<string>;
  skipped: Set<string>;
}

export const noChoices = (): BoardChoices => ({ pinned: new Set(), skipped: new Set() });

const emptyBuckets = (): Buckets => ({
  lt1d: 0,
  d1to3: 0,
  d3to7: 0,
  d7to10: 0,
  d10to14: 0,
  d14plus: 0,
  never: 0,
});

/** Every configured board with its lane, last completed time and the owner's choices. */
export function buildIndex(
  configured: SourceConfig[],
  state: Map<string, SourceState>,
  lanes: LaneDef[],
  choices: BoardChoices,
): BoardEntry[] {
  const laneOf = new Map(lanes.flatMap((l) => l.platforms.map((p) => [p, l.name] as const)));
  return configured.map((s) => {
    const row = state.get(s.id);
    return {
      source: s.id,
      lane: laneOf.get(s.platform) ?? null,
      lastCompletedAt: row?.lastCompleteRunAt
        ? new Date(row.lastCompleteRunAt * 1000).toISOString()
        : null,
      status: row?.lastStatus ?? null,
      pinned: choices.pinned.has(s.id),
      skipped: choices.skipped.has(s.id),
      dead: isDeadOrRetiring(row),
    };
  });
}

function laneNumbers(entries: BoardEntry[], now: number): LaneFreshness {
  const buckets = emptyBuckets();
  let oldest: number | null = null;
  for (const e of entries) {
    if (!e.lastCompletedAt) {
      buckets.never++;
      continue;
    }
    const at = Date.parse(e.lastCompletedAt);
    if (oldest === null || at < oldest) oldest = at;
    const days = (now - at) / DAY;
    const edge = EDGES.find(([, upTo]) => days < upTo);
    buckets[edge ? edge[0] : "d14plus"]++;
  }
  return {
    total: entries.length,
    oldestCompletedAt: oldest === null ? null : new Date(oldest).toISOString(),
    buckets,
  };
}

/**
 * Aggregates of the index: overall and per lane. Skipped, dead and laneless boards are counted apart, not aged: a
 * sweep can neither refresh them nor be blamed for them.
 */
export function summarize(entries: BoardEntry[], now: number, staleHours = 20): Freshness {
  const live = entries.filter((e) => !e.skipped && !e.dead);
  const counted = live.filter((e) => e.lane !== null);
  const times = counted
    .flatMap((e) => (e.lastCompletedAt ? [Date.parse(e.lastCompletedAt)] : []))
    .sort((a, b) => a - b);
  const median = times.length ? times[Math.floor((times.length - 1) / 2)] : undefined;
  const byLane = new Map<string, BoardEntry[]>();
  for (const e of counted)
    byLane.set(e.lane ?? "none", [...(byLane.get(e.lane ?? "none") ?? []), e]);
  return {
    updatedAt: new Date(now).toISOString(),
    ...laneNumbers(counted, now),
    medianCompletedAt: median === undefined ? null : new Date(median).toISOString(),
    dueNow: counted.filter(
      (e) => !e.lastCompletedAt || now - Date.parse(e.lastCompletedAt) > staleHours * 3_600_000,
    ).length,
    staleHours,
    skipped: entries.filter((e) => e.skipped).length,
    dead: entries.filter((e) => e.dead && !e.skipped).length,
    unlaned: live.length - counted.length,
    lanes: Object.fromEntries([...byLane].map(([name, list]) => [name, laneNumbers(list, now)])),
  };
}

/** Atomic write, so the app never reads half a file. */
export function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

/** `boards.json`: `{"pinned": [...], "skipped": [...]}`. Missing is empty; anything else wrong throws. */
export function readChoices(path: string): BoardChoices {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return noChoices();
    throw error;
  }
  return parseChoices(text);
}

export function parseChoices(text: string): BoardChoices {
  const raw = JSON.parse(text) as { pinned?: unknown; skipped?: unknown } | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("boards.json must be an object");
  const list = (key: "pinned" | "skipped") => {
    const v = raw[key];
    if (v === undefined) return new Set<string>();
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
      throw new Error(`boards.json: ${key} must be a list of board ids`);
    return new Set(v as string[]);
  };
  return { pinned: list("pinned"), skipped: list("skipped") };
}
