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
  /**
   * Requests per second across every host of the lane (a per-IP cap some ATSes enforce across pods). Absent: no
   * lane-wide cap; each host follows `perHost` and `gapMs`.
   */
  maxRequestsPerSecond?: number;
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
const paced = (def: LaneDef, maxRequestsPerSecond: number): LaneDef => ({
  ...def,
  maxRequestsPerSecond,
});

/**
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
  // Light: about one listing request per board. boards-api.greenhouse.io answered 429 at 4 requests at a time
  // (2026-12-29, at ~830 boards a minute), and the breaker then held every board for 5 minutes: 3 is the ceiling.
  lane("greenhouse", ["greenhouse"], 24, 3, 0, undefined, 3),
  // Light: about one listing request per board.
  lane("lever", ["lever"], 16, 3, 0, undefined, 4),
  // Light: about one listing request per board.
  lane("ashby", ["ashby"], 16, 3, 0, undefined, 4),
  // Light: one listing plus details only for changed postings.
  lane("smartrecruiters", ["smartrecruiters"], 12, 3, 0, undefined, 10),
  // Heavy: Workday boards average ~75 requests (listing pages plus a detail call per changed posting) and Workday
  // throttles the IP across pods: 30 boards at a 250 ms gap per pod drew 429s within seconds, while 3 boards at
  // that gap sustained ~8.5 requests a second with no 429s. Run several boards on distinct pods (11 pods in the
  // catalog, dominated by wd1/wd5/wd3), one or two requests per pod at a time, under a lane-wide 8 requests a
  // second. Measured 2026-12-24: 3 boards at 250 ms per pod held ~8.5/s clean; a burst of 30 across pods was
  // refused, and a wide lane must not multiply the IP rate. The lane pacer enforces the aggregate rate; the
  // per-pod gap stays 250 ms and `pick` spreads boards over idle pods before stacking one.
  // 2026-12-25: after ~29,000 requests in 9 hours at that pace, Workday answered every wd pod from this IP with a
  // 429 "Security Check" page; it lifted minutes after the lane paused. The limit looks like sustained IP volume,
  // not bursts, so the lane now runs 3 boards, one request per pod every 750 ms, under 3 requests a second lane-wide (a daily
  // pass of ~40,000 requests still fits in about 4 hours).
  paced(multiHost(heavy(lane("workday", ["workday"], 3, 1, 750, undefined, 1, 750))), 3),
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
  // Walmart is latency-bound, not gap-bound: a job page takes about 0.7 s, so a ceiling of 3 requests in
  // parallel capped it near 2 a second. 8 in parallel reaches ~11 a second, which leaves the start gap as the
  // limit: measured 240 requests a minute, exactly one every 250 ms, so the floor goes to 200 ms (5 a second).
  heavy(lane("walmart", ["walmart"], 1, 3, 700, undefined, 8, 200)),
  // Heavy: Microsoft lists by paging /api/pcsx/search (10 rows, ~200 pages) plus one detail per changed posting.
  // Fixed 1 request/second (1000 ms floor, no probing below, one in flight): the rate Microsoft tolerated.
  heavy(lane("microsoft", ["microsoft"], 1, 1, 1000, undefined, 1, 1000)),
  // Heavy: Starbucks' search pages ~21,200 postings (~2,124 pages) and details ~21,200 postings; fixed 1 request/s
  // is ~6.5 h for the first sync (listing ~35 min). A run yields after 6 h and closes partial keeping its applied
  // postings, so the first sync finishes in two runs; later syncs fetch only changed postings.
  heavy(lane("starbucks", ["starbucks"], 1, 1, 1000, undefined, 1, 1000)),
  // Heavy: Apple's own site costs ~6,800 requests.
  heavy(lane("apple", ["apple"], 2, 3, 150, undefined, 6)),
  // Heavy: single-employer site with large listings and detail fetches.
  heavy(lane("meta", ["meta"], 2, 2, 500, undefined, 4, 250)),
  multiHost(
    // Heavy: Google is ~151 listing pages and the other big sites are similarly large.
    heavy(
      lane("big-sites", ["google", "amazon", "netflix", "ibm", "goldman", "tiktok"], 4, 2, 0, {
        google: { gapMs: 250 },
        amazon: { perHost: 1, gapMs: 500 },
        // Netflix answers 429 after ~25 offset pages at 1 request a second; 3 seconds leaves headroom.
        netflix: { perHost: 1, gapMs: 3000 },
        goldman: { perHost: 1 },
        tiktok: { perHost: 1, gapMs: 500 },
      }),
    ),
  ),
  multiHost(
    // Heavy: the other employer-owned sites (TalentBrew, Phenom, SuccessFactors, FedEx) and the Eightfold
    // tenants. The Eightfold search hosts use fixed floors (1 request/s, Qualcomm 2.5 s because it
    // throttles above ~30 requests a minute); the idle-host picker spreads the small number of boards so each host
    // keeps its own fixed pace.
    heavy(
      lane(
        "employer-sites",
        ["radancy", "phenom", "successfactors", "fedex", "qualcomm", "morganstanley", "ericsson"],
        6,
        2,
        500,
        {
          radancy: { perHost: 1, gapMs: 700 },
          phenom: { perHost: 2, gapMs: 500 },
          successfactors: { perHost: 2, gapMs: 500 },
          fedex: { perHost: 2, gapMs: 500 },
          qualcomm: { perHost: 1, gapMs: 2500 },
          morganstanley: { perHost: 1, gapMs: 1000 },
          ericsson: { perHost: 1, gapMs: 1000 },
        },
        2,
        500,
      ),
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
