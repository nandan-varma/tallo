import type { Cpu } from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";
import type { Logger } from "pino";
import type { Api } from "../api.ts";
import type { SourceState } from "../due.ts";
import { dueSources, isDeadOrRetiring, isDue } from "../due.ts";
import { syncSource } from "../sync.ts";
import { parseRetryAfter } from "./classify.ts";
import type { Cost, RunBoard, Sweep } from "./controller.ts";
import type { BoardChoices } from "./freshness.ts";
import type { LaneDef } from "./settings.ts";

/** Rough D1 rows per posting written: a new posting touches about 20, a changed one 3, a closed one 5. */
/** Detail fetches one board may have in flight; the lane's host limiter decides how many actually run. */
const DETAIL_MAX = 8;
const ROWS_NEW = 20;
const ROWS_CHANGED = 3;
const ROWS_CLOSED = 5;
const ROWS_RUN = 8;

/** Estimated cost of one run: rows written (D1) and objects put (R2). Never-synced boards write new rows. */
export function estimateCost(usage: {
  applied: number;
  closed: number;
  descriptions: number;
  rawPacks: number;
  firstRun: boolean;
}): Cost {
  const perPosting = usage.firstRun ? ROWS_NEW : ROWS_CHANGED;
  return {
    rows: ROWS_RUN + usage.applied * perPosting + usage.closed * ROWS_CLOSED,
    r2Puts: usage.descriptions + usage.rawPacks,
  };
}

/**
 * Due boards by lane. Computed once, with the staleness horizon fixed at `now`: boards completed after
 * it are never due again, and boards that age out later are not queued. Order is dueSources' order:
 * never synced first, then the oldest completed run. Boards the owner skips are left out; pinned ones go first in
 * their lane.
 */
export function planSweep(
  configured: SourceConfig[],
  state: Map<string, SourceState>,
  lanes: LaneDef[],
  options: {
    staleHours: number;
    heavyStaleHours?: number;
    now: number;
    only?: string[];
    choices?: BoardChoices;
  },
): Map<string, SourceConfig[]> {
  const heavyStaleHours = options.heavyStaleHours ?? options.staleHours;
  const laneOf = new Map(lanes.flatMap((l) => l.platforms.map((p) => [p, l.name] as const)));
  const work = new Map<string, SourceConfig[]>(lanes.map((l) => [l.name, []]));
  const { pinned, skipped } = options.choices ?? {
    pinned: new Set<string>(),
    skipped: new Set<string>(),
  };
  for (const lane of lanes) {
    if (options.only?.length && !options.only.includes(lane.name)) continue;
    const boards = configured.filter(
      (s) => laneOf.get(s.platform) === lane.name && !skipped.has(s.id),
    );
    const staleHours = lane.heavy ? heavyStaleHours : options.staleHours;
    const due = dueSources(boards, state, {
      cutoff: options.now / 1000 - staleHours * 3600,
      now: options.now / 1000,
    });
    work.set(lane.name, [
      ...due.filter((b) => pinned.has(b.id)),
      ...due.filter((b) => !pinned.has(b.id)),
    ]);
  }
  return work;
}

/** When each lane's boards become due, hour by hour around now, for the menu-bar app. */
export interface DuePlan {
  updatedAt: string;
  staleHours: number;
  heavyStaleHours: number;
  hours: number;
  /**
   * Per lane and hour: `dueAt`, boards due then; `waitedAt`, the longest any of them has been due without a break
   * (hours, counted from the start of the window at most). A board can drop out of due (the empty-board back-off), so
   * the wait cannot be read from the counts.
   */
  lanes: Record<string, { heavy: boolean; dueAt: number[]; waitedAt: number[] }>;
}

/**
 * Counts of boards per lane that `planSweep` would take at `now + (i - hours) h`, for i = 0..2*hours
 * (index `hours` is due now), given the state known now. Uses the same due rule as `planSweep`, with
 * no `only` filter and skipped boards left out; pinned boards only reorder a lane, so counts ignore them.
 */
export function duePlan(
  configured: SourceConfig[],
  state: Map<string, SourceState>,
  lanes: LaneDef[],
  options: {
    staleHours: number;
    heavyStaleHours?: number;
    now: number;
    choices?: BoardChoices;
    hours?: number;
  },
): DuePlan {
  const hours = options.hours ?? 48;
  const heavyStaleHours = options.heavyStaleHours ?? options.staleHours;
  const size = 2 * hours + 1;
  const laneOf = new Map(lanes.flatMap((l) => l.platforms.map((p) => [p, l.name] as const)));
  const laneByName = new Map(lanes.map((l) => [l.name, l]));
  const skipped = options.choices?.skipped ?? new Set<string>();
  const counts = new Map(lanes.map((l) => [l.name, new Array<number>(size).fill(0)]));
  const waits = new Map(lanes.map((l) => [l.name, new Array<number>(size).fill(0)]));
  for (const source of configured) {
    if (skipped.has(source.id)) continue;
    const row = state.get(source.id);
    if (isDeadOrRetiring(row)) continue;
    const laneName = laneOf.get(source.platform);
    const lane = laneName === undefined ? undefined : laneByName.get(laneName);
    const dueAt = lane === undefined ? undefined : counts.get(lane.name);
    const waitedAt = lane === undefined ? undefined : waits.get(lane.name);
    if (!lane || !dueAt || !waitedAt) continue;
    const staleHours = lane.heavy ? heavyStaleHours : options.staleHours;
    let since: number | undefined;
    for (let i = 0; i < size; i++) {
      const now = options.now + (i - hours) * 3_600_000;
      if (!isDue(row, now / 1000 - staleHours * 3600, now / 1000)) {
        since = undefined;
        continue;
      }
      since ??= i;
      dueAt[i]!++;
      waitedAt[i] = Math.max(waitedAt[i]!, i - since);
    }
  }
  return {
    updatedAt: new Date(options.now).toISOString(),
    staleHours: options.staleHours,
    heavyStaleHours,
    hours,
    lanes: Object.fromEntries(
      lanes.map((l) => [
        l.name,
        {
          heavy: l.heavy,
          dueAt: counts.get(l.name) ?? new Array<number>(size).fill(0),
          waitedAt: waits.get(l.name) ?? new Array<number>(size).fill(0),
        },
      ]),
    ),
  };
}

interface BoardDeps {
  api: Api;
  net: typeof fetch;
  cpu?: Cpu;
  log: Logger;
  runnerId: string;
  version: string;
  state: Map<string, SourceState>;
}

/** The host a fetch goes to, or undefined when the input has no parseable URL. */
function hostOf(input: Parameters<typeof fetch>[0]): string | undefined {
  try {
    return new URL(typeof input === "string" || input instanceof URL ? input : input.url).host;
  } catch {
    return undefined;
  }
}

/**
 * ky's HTTPError carries the response body on `data`, not in its message. Put the API's `error` text into
 * the message so an issue recorded by the collect engine (e.g. a lapsed run's 409) can be classified.
 */
export async function withErrorText<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const body = (error as { data?: { error?: unknown } } | null)?.data?.error;
    if (error instanceof Error && typeof body === "string" && !error.message.includes(body))
      error.message = `${error.message}: ${body}`;
    throw error;
  }
}

/** The real board runner: `syncSource` through the lane's limiter, watching the lane's responses. */
export function createBoardRunner(deps: BoardDeps): RunBoard {
  return async (source, lane) => {
    const usage = { applied: 0, closed: 0, descriptions: 0, rawPacks: 0 };
    const laneFetch: typeof fetch = async (input, init) => {
      const host = hostOf(input);
      if (host) lane.noteHost(source, host);
      const response = await deps.net(input, init);
      lane.observe(
        response.status,
        parseRetryAfter(response.headers.get("retry-after")),
        Date.now(),
        host,
      );
      return response;
    };
    const api: Api = {
      ...deps.api,
      applyJobs: async (runId, jobs, uploaded) => {
        const result = await withErrorText(() => deps.api.applyJobs(runId, jobs, uploaded));
        usage.applied += result.applied;
        return result;
      },
      putJd: async (hash, gz) => {
        await withErrorText(() => deps.api.putJd(hash, gz));
        usage.descriptions++;
      },
      putRaw: async (runId, gz) => {
        const key = await withErrorText(() => deps.api.putRaw(runId, gz));
        usage.rawPacks++;
        return key;
      },
      finalize: async (runId, body) => {
        const result = await deps.api.finalize(runId, body);
        usage.closed += result.closed;
        return result;
      },
    };
    const outcome = await syncSource(source, {
      api,
      log: deps.log,
      limiter: lane.limiterFor(source.platform),
      // The host limiter is the authority on how many requests a host sees, and it follows a live `perHost`;
      // a queue sized to perHost at board start would freeze a big board at the rate it began with.
      detailConcurrency: DETAIL_MAX,
      fetch: laneFetch,
      ...(deps.cpu ? { cpu: deps.cpu } : {}),
      runnerId: deps.runnerId,
      version: deps.version,
    });
    const firstRun = !deps.state.get(source.id)?.lastCompleteRunAt;
    return { outcome, cost: estimateCost({ ...usage, firstRun }) };
  };
}

/**
 * A fetch for the ingest API that reports each response and its latency to the sweep's D1 guard. Planning reads the
 * source list before the sweep exists, so the sweep may be absent.
 */
export function guardedFetch(base: typeof fetch, sweep: () => Sweep | undefined): typeof fetch {
  return async (input, init) => {
    const started = Date.now();
    try {
      const response = await base(input, init);
      sweep()?.observeApi(
        response.status,
        Date.now() - started,
        parseRetryAfter(response.headers.get("retry-after")),
        started,
      );
      return response;
    } catch (error) {
      sweep()?.observeApi(0, Date.now() - started, undefined, started);
      throw error;
    }
  };
}
