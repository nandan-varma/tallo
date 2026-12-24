/** Lane definitions and the control file: what the owner or the orchestrator may change while a sweep runs. */

export interface LaneSettings {
  /** Boards collected in parallel (the live value: AIMD moves it, an edit sets it). */
  concurrency: number;
  /** The most AIMD may raise `concurrency` to. */
  ceiling: number;
  /** Parallel requests to one host. */
  perHost: number;
  /** The most the controller may raise `perHost` to. */
  perHostCeiling: number;
  /** Minimum gap between request starts per host. AIMD raises it after a 429 and an edit sets it. */
  gapMs: number;
  /**
   * The smallest gap the controller may probe down to with clean boards, when it is below `gapMs`.
   * Absent: `gapMs`, so the lane never probes faster than configured. A platform `floors` gap still wins.
   */
  floorMs?: number;
  paused: boolean;
  enabled: boolean;
}

export interface LaneDef {
  name: string;
  platforms: string[];
  settings: LaneSettings;
  /** Platforms that need a tighter limit than the lane: their own host cap and start gap. */
  floors?: Record<string, { perHost?: number; gapMs?: number }>;
  /** Many hosts (a tenant or site each): a 429 slows its host, not the lane. Absent: one host, lane-wide. */
  multiHost?: boolean;
  /** Hundreds to thousands of requests per board: refreshed on the longer heavy-lane interval. */
  heavy: boolean;
}

const lane = (
  name: string,
  platforms: string[],
  concurrency: number,
  perHost: number,
  gapMs = 0,
  floors?: LaneDef["floors"],
  perHostCeiling = perHost,
  floorMs?: number,
): LaneDef => ({
  name,
  platforms,
  settings: {
    concurrency,
    ceiling: concurrency,
    perHost,
    perHostCeiling: Math.max(perHost, perHostCeiling),
    gapMs,
    ...(floorMs === undefined ? {} : { floorMs }),
    paused: false,
    enabled: true,
  },
  ...(floors ? { floors } : {}),
  heavy: false,
});

const multiHost = (def: LaneDef): LaneDef => ({ ...def, multiHost: true });
const heavy = (def: LaneDef): LaneDef => ({ ...def, heavy: true });

/**
 * Defaults from the old scripts/sweep.ts: about 40 boards in flight in total.
 *
 * For a single-host lane `concurrency` is not a politeness setting - `perHost` is, and it is shared by every board of
 * the lane, so the requests one host sees do not grow with more boards. Concurrency is how much *ingest* work the
 * lane may overlap. Measured on 25 Greenhouse boards: ~1 source request and ~7 ingest calls a board, wall 1.8 s of
 * which the source was 0.05-0.15 s and the rest API round trips. So a catalog lane is limited by round trips, not by
 * the source, and a handful of boards in flight leaves the API idle.
 *
 * With the runner key the API no longer paces the runner (see `KEYED_REQUESTS_PER_SECOND`), so the light lanes take
 * more boards at once to overlap those round trips: `perHost` still caps what each job board sees, and the D1 guard
 * halves the boards in flight when ingest answers 503 or slows down.
 */
export const LANES: LaneDef[] = [
  // Light: about one listing request per board.
  lane("greenhouse", ["greenhouse"], 24, 5, 0, undefined, 6),
  // Light: about one listing request per board.
  lane("lever", ["lever"], 16, 3, 0, undefined, 4),
  // Light: about one listing request per board.
  lane("ashby", ["ashby"], 16, 3, 0, undefined, 4),
  // Light: one listing plus details only for changed postings.
  lane("smartrecruiters", ["smartrecruiters"], 12, 3, 0, undefined, 10),
  // Heavy: Workday averages ~1,450 requests a board (listing pages plus a detail GET per changed posting).
  // 250 ms between request starts is what the fixed driver used; Workday boards are request-bound, so the
  // controller probes down to 100 ms (10 a second per pod) and backs off from there when a pod says 429.
  // Boards only wait on their own pod, so the lane keeps many pods busy at once. Measured: 6 boards left the lane
  // waiting on the limiter 70% of the time while other tenants' pods sat idle, and one board cannot exceed ~1.7
  // requests a second (Workday pages 20 postings at a time and its details wait on the pod). A pod allows 4 a
  // second at a 250 ms gap, so ~2.5 boards per pod saturate one; 105 boards spread over ~40 pods wants a wide lane.
  // perHost is per pod and shares that 4 a second: at 6 in parallel a pod did 3.2 a second (1.9 s a request), so
  // the ceiling is 10 — past the gap's own cap, which is where the polite limit is.
  // Measured 2026-12-24: once lanes shared slots fairly, 14 Workday boards in flight drew 225 429s in 10 minutes
  // across many pods at once (Workday throttles the IP, not only the pod) and finished none; 6 still drew 67 in 10
  // minutes. 3, the share it had before, drew about one in 16 minutes, so the lane holds 3.
  multiHost(heavy(lane("workday", ["workday"], 3, 4, 250, undefined, 10, 250))),
  multiHost(
    // Heavy: Oracle answers 8.6 MB in 25 requests a board (iCIMS is similar): source latency, not the limiter, so more boards in parallel is
    // the lever (measured 0.46 requests a second per board with 2 boards in flight). Probing to 100 ms drew 217
    // 429s from fa.us2, so its floor is the 250 ms it starts at.
    heavy(
      lane("oracle-icims", ["oraclecloud", "icims"], 8, 3, 250, { icims: { perHost: 3 } }, 8, 250),
    ),
  ),
  multiHost(
    // Light: small ATS boards take a handful of listing requests each.
    lane(
      "small-ats",
      [
        "jobvite",
        "recruitee",
        "teamtailor",
        "bamboohr",
        "personio",
        "workable",
        "rippling",
        "gem",
        "pinpoint",
        "breezy",
      ],
      20,
      3,
      0,
      {
        jobvite: { perHost: 1, gapMs: 3000 },
        bamboohr: { perHost: 2, gapMs: 250 },
        personio: { perHost: 2, gapMs: 250 },
        workable: { perHost: 2, gapMs: 250 },
        breezy: { perHost: 2 },
      },
      3,
    ),
  ),
  // Heavy: Walmart's first sync is ~15,000 requests.
  // Walmart is latency-bound, not gap-bound: a job page takes about 0.7 s, so the old ceiling of 3 requests in
  // parallel capped it near 2 a second. 8 in parallel reaches ~11 a second, which leaves the start gap as the
  // limit: measured 240 requests a minute, exactly one every 250 ms, so the floor goes to 200 ms (5 a second).
  heavy(lane("walmart", ["walmart"], 1, 3, 700, undefined, 8, 200)),
  // Heavy: Microsoft boards cost ~2,600 requests.
  heavy(lane("microsoft", ["microsoft"], 1, 2, 1000, undefined, 4)),
  // Heavy: Starbucks boards cost ~22,000 requests.
  heavy(lane("starbucks", ["starbucks"], 1, 2, 1000, undefined, 4)),
  // Heavy: Apple's own site costs ~6,800 requests.
  heavy(lane("apple", ["apple"], 2, 3, 150, undefined, 6)),
  // Heavy: single-employer site with large listings and detail fetches.
  heavy(lane("meta", ["meta"], 2, 2, 500, undefined, 4, 250)),
  multiHost(
    // Heavy: Google is ~151 listing pages and the other big sites are similarly large.
    heavy(
      lane("big-sites", ["google", "amazon", "netflix", "ibm", "goldman"], 4, 2, 0, {
        google: { gapMs: 250 },
        amazon: { perHost: 1, gapMs: 500 },
        netflix: { perHost: 1, gapMs: 1000 },
        goldman: { perHost: 1 },
      }),
    ),
  ),
];

export interface GlobalSettings {
  maxInFlight: number;
  paused: boolean;
  stop: boolean;
}
export interface BudgetSettings {
  maxRowsWritten: number;
}
export const DEFAULT_GLOBAL: GlobalSettings = { maxInFlight: 80, paused: false, stop: false };
/** Estimated D1 rows written; at this the sweep holds every lane and asks the owner. */
export const DEFAULT_BUDGET: BudgetSettings = { maxRowsWritten: 6_000_000 };

type Check = (v: unknown) => string | undefined;
const int =
  (min: number, max: number): Check =>
  (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
      ? undefined
      : `must be an integer from ${min} to ${max}`;
const bool: Check = (v) => (typeof v === "boolean" ? undefined : "must be true or false");

const FIELDS: Record<"global" | "budget" | "lane", Record<string, Check>> = {
  global: { maxInFlight: int(1, 200), paused: bool, stop: bool },
  budget: { maxRowsWritten: int(1, 1e12) },
  lane: {
    concurrency: int(1, 64),
    ceiling: int(1, 64),
    perHost: int(1, 64),
    perHostCeiling: int(1, 64),
    gapMs: int(0, 600_000),
    paused: bool,
    enabled: bool,
  },
};

/** One flat edit: where it goes and what to set. */
export interface Edit {
  scope: "global" | "budget" | "lane";
  lane?: string;
  key: string;
  value: number | boolean;
}

const asObject = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * The valid edits in a control file, and a message for each invalid one. Never throws: a bad value, an
 * unknown key or lane, or a file of the wrong shape is reported and skipped.
 */
export function readEdits(
  raw: unknown,
  laneNames: readonly string[],
): { edits: Edit[]; errors: string[] } {
  const edits: Edit[] = [];
  const errors: string[] = [];
  const section = (scope: Edit["scope"], path: string, values: unknown, laneName?: string) => {
    const o = asObject(values);
    if (!o) return void errors.push(`${path} must be an object`);
    for (const [key, value] of Object.entries(o)) {
      const check = FIELDS[scope][key];
      const problem = check ? check(value) : "unknown setting";
      if (problem) errors.push(`${path}.${key}=${JSON.stringify(value)}: ${problem}`);
      else
        edits.push({
          scope,
          key,
          value: value as number | boolean,
          ...(laneName ? { lane: laneName } : {}),
        });
    }
  };
  const root = asObject(raw);
  if (!root) return { edits, errors: ["control file must be a JSON object"] };
  if (root.global !== undefined) section("global", "global", root.global);
  if (root.budget !== undefined) section("budget", "budget", root.budget);
  if (root.lanes !== undefined) {
    const lanes = asObject(root.lanes);
    if (!lanes) errors.push("lanes must be an object");
    else
      for (const [name, values] of Object.entries(lanes)) {
        if (laneNames.includes(name)) section("lane", `lanes.${name}`, values, name);
        else errors.push(`lanes.${name}: unknown lane`);
      }
  }
  return { edits, errors };
}

/** `5`, `true`, `250` from a command line word. Anything else stays a string and fails validation. */
export function parseWord(word: string): number | boolean | string {
  if (word === "true") return true;
  if (word === "false") return false;
  return word.trim() !== "" && Number.isFinite(Number(word)) ? Number(word) : word;
}
