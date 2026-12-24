// Liveness check for the public catalog: `node scripts/liveness.ts` (or `pnpm liveness`).
// Fetches https://tallo.nandan.fyi/status.json (one request, no auth) and fails when the share of active boards
// listed in the last 24 hours falls below LISTED_1D_FLOOR, or when the hourly snapshot or the newest collection
// run is older than RUN_MAX_AGE_SECONDS. No dependencies beyond Node.

export interface StatusSummary {
  asOf: number;
  boards: number;
  freshness: {
    listed1d: number | null;
    listed7d: number;
    newestRunAt: number | null;
  };
}

/**
 * Current catalog: about 10,045 of 11,600 boards (87%) listed within a day. A 70% floor leaves room for the normal
 * sweep cadence and a heavy-lane 48h refresh while catching a stopped sweep or a broad platform failure.
 */
export const LISTED_1D_FLOOR = 0.7;

/**
 * The API's housekeeping refreshes the snapshot every 4 hours (the catalog recount is weekly), and sweeps run often
 * enough that the newest board run is minutes or a couple of hours old. Six hours catches a stalled cron or collector
 * long before postings hide at 14 days, while leaving room for the one-hour edge cache around the snapshot.
 */
export const MAX_AGE_SECONDS = 6 * 3600;

/**
 * Collection runs on the owner's Mac, which sleeps overnight, so the newest run may be many hours old on a healthy
 * day. A day without any run means the sweep is broken or stopped, not asleep.
 */
export const RUN_MAX_AGE_SECONDS = 24 * 3600;

export interface Verdict {
  ok: boolean;
  failures: string[];
  share: number | null;
}

export function evaluate(value: unknown, now: number): Verdict {
  const failures: string[] = [];
  if (!value || typeof value !== "object") {
    return { ok: false, failures: ["status JSON is not an object"], share: null };
  }
  const s = value as Partial<StatusSummary>;
  const f = s.freshness && typeof s.freshness === "object" ? s.freshness : {};

  if (typeof s.asOf !== "number" || !Number.isInteger(s.asOf) || s.asOf <= 0) {
    failures.push(`snapshot asOf is invalid: ${String(s.asOf)}`);
  } else if (now - s.asOf > MAX_AGE_SECONDS) {
    failures.push(
      `snapshot is ${Math.round((now - s.asOf) / 60)} minutes old (max ${MAX_AGE_SECONDS / 3600}h)`,
    );
  }

  let share: number | null = null;
  if (typeof s.boards !== "number" || !Number.isInteger(s.boards) || s.boards <= 0) {
    failures.push(`boards count is invalid: ${String(s.boards)}`);
  } else {
    const listed = f.listed1d;
    if (
      typeof listed !== "number" ||
      !Number.isInteger(listed) ||
      listed < 0 ||
      listed > s.boards
    ) {
      failures.push(`boards listed in the last 24h is missing or invalid: ${String(listed)}`);
    } else {
      share = listed / s.boards;
      if (share < LISTED_1D_FLOOR) {
        failures.push(
          `boards listed in the last 24h: ${listed}/${s.boards} (${(share * 100).toFixed(1)}%) is below ${LISTED_1D_FLOOR * 100}%`,
        );
      }
    }
  }

  const newestRunAt = f.newestRunAt;
  if (typeof newestRunAt !== "number" || !Number.isInteger(newestRunAt) || newestRunAt <= 0) {
    failures.push(`newest collection run is missing or invalid: ${String(newestRunAt)}`);
  } else if (now - newestRunAt > RUN_MAX_AGE_SECONDS) {
    failures.push(
      `last collection run is ${Math.round((now - newestRunAt) / 60)} minutes old (max ${RUN_MAX_AGE_SECONDS / 3600}h)`,
    );
  }

  return { ok: failures.length === 0, failures, share };
}

export async function run(
  url = process.env.TALLO_STATUS_URL ?? "https://tallo.nandan.fyi/status.json",
  now = Math.floor(Date.now() / 1000),
): Promise<Verdict> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`status request failed: ${response.status} ${url}`);
  const body = (await response.json()) as Partial<StatusSummary> | null;
  const verdict = evaluate(body, now);
  const share =
    verdict.share === null
      ? "n/a"
      : `${(verdict.share * 100).toFixed(1)}% (${body?.freshness?.listed1d ?? "?"}/${body?.boards ?? "?"})`;
  const lastRunAge =
    typeof body?.freshness?.newestRunAt === "number"
      ? `${Math.round((now - body.freshness.newestRunAt) / 60)}m`
      : "n/a";
  console.log(
    `${verdict.ok ? "ok  " : "FAIL"} status: listed 1d ${share}; snapshot age ${typeof body?.asOf === "number" ? Math.round((now - body.asOf) / 60) : "?"}m; last run age ${lastRunAge}`,
  );
  for (const failure of verdict.failures) console.error(`FAIL ${failure}`);
  return verdict;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const verdict = await run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return { ok: false, failures: [], share: null } satisfies Verdict;
  });
  if (!verdict.ok) process.exitCode = 1;
}
