import { randomUUID } from "node:crypto";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  collectSource,
  createHttpIngest,
  createPlatformLimiter,
  IngestHttpError,
  type Log,
  type Outcome,
} from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";

/**
 * The daily AWS canary: proof that collection still works from a second network and runtime. It claims a few due
 * boards on platforms whose listing carries every posting (a board costs a request or two) and collects them with
 * the same engine the Mac runs. The Mac collects everything else.
 */

/** Platforms whose listing response carries full postings: no per-posting detail requests. */
export const CANARY_PLATFORMS = ["ashby", "greenhouse", "lever"] as const;
/** Boards collected in parallel; the shared host limiter still paces each host by its policy. */
const CONCURRENCY = 4;
/** Kept back from the Lambda's remaining time so every started run can finalize before the timeout. */
const RESERVE_MS = 30_000;
/** A board is not started with less than this left; it stays leased and is due again after the lease. */
const MIN_BOARD_MS = 60_000;

/** A claimed board, with the listing validator its last complete run stored. */
export interface ClaimedBoard {
  source: SourceConfig;
  validator: string | null;
}

export interface CanaryDeps {
  claim(limit: number): Promise<ClaimedBoard[]>;
  collect(board: ClaimedBoard, maxRunMs: number): Promise<Outcome>;
  remainingMs(): number;
  log: Log;
}

export interface CanarySummary {
  claimed: number;
  complete: number;
  partial: number;
  /** Another collector held the board (the Mac was running it): not a failure. */
  busy: number;
  /** Not started: too little time left. */
  skipped: number;
  /** The run could not be collected or finalized at all (API unreachable, a bug). */
  failed: number;
  requests: number;
}

/** Collect up to `limit` claimed boards. Throws after the pass when any board failed, so the Lambda alarm fires. */
export async function runCanary(deps: CanaryDeps, limit: number): Promise<CanarySummary> {
  const boards = await deps.claim(limit);
  const summary: CanarySummary = {
    claimed: boards.length,
    complete: 0,
    partial: 0,
    busy: 0,
    skipped: 0,
    failed: 0,
    requests: 0,
  };
  let next = 0;
  const lane = async () => {
    for (let board = boards[next++]; board; board = boards[next++]) {
      const budget = deps.remainingMs() - RESERVE_MS;
      if (budget < MIN_BOARD_MS) {
        summary.skipped++;
        continue;
      }
      try {
        const outcome = await deps.collect(board, budget);
        summary.requests += outcome.requests;
        if (outcome.listingComplete && outcome.detailsComplete) summary.complete++;
        else summary.partial++;
        deps.log.info(
          {
            source: board.source.id,
            listingComplete: outcome.listingComplete,
            detailsComplete: outcome.detailsComplete,
            changed: outcome.changed,
            requests: outcome.requests,
            issues: outcome.issues.slice(0, 3).map((i) => `${i.code}: ${i.message}`),
          },
          "board done",
        );
      } catch (error) {
        if (error instanceof IngestHttpError && error.status === 409) {
          summary.busy++;
          deps.log.info({ source: board.source.id, error: error.message }, "board busy");
        } else {
          summary.failed++;
          deps.log.error({ source: board.source.id, error: String(error) }, "board failed");
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, boards.length) }, lane));
  deps.log.info({ ...summary }, "canary done");
  if (summary.failed > 0)
    throw new Error(`${summary.failed} of ${summary.claimed} canary boards failed`);
  return summary;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

const log: Log = {
  info: (obj, msg) => console.log(JSON.stringify({ level: "info", msg, ...obj })),
  warn: (obj, msg) => console.warn(JSON.stringify({ level: "warn", msg, ...obj })),
  error: (obj, msg) => console.error(JSON.stringify({ level: "error", msg, ...obj })),
};

/** Lambda entry point, invoked once a day by EventBridge Scheduler. */
export async function handler(
  _event: unknown,
  context: { getRemainingTimeInMillis(): number },
): Promise<CanarySummary> {
  const baseUrl = requireEnv("TALLO_API_URL").replace(/\/$/, "");
  const parameter = await new SSMClient({}).send(
    new GetParameterCommand({ Name: requireEnv("INGEST_TOKEN_PARAM"), WithDecryption: true }),
  );
  const token = parameter.Parameter?.Value;
  if (!token) throw new Error("The ingest token parameter is missing or empty");
  const limit = Number(requireEnv("BOARDS_PER_RUN"));
  const version = requireEnv("COLLECTOR_VERSION");
  const ingest = createHttpIngest({ baseUrl, token });
  const limiter = createPlatformLimiter();
  return runCanary(
    {
      claim: async (n) => {
        const response = await fetch(`${baseUrl}/v1/sources/claim`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ platforms: CANARY_PLATFORMS, limit: n }),
        });
        if (!response.ok)
          throw new Error(`Claim answered ${response.status}: ${await response.text()}`);
        const claimed = (await response.json()) as (SourceConfig & {
          listingValidator: string | null;
        })[];
        return claimed.map(({ listingValidator, ...source }) => ({
          source,
          validator: listingValidator,
        }));
      },
      collect: ({ source, validator }, maxRunMs) =>
        collectSource(
          source,
          { runId: randomUUID(), runnerId: "aws-lambda", version, validator },
          { ingest, log, limiter, maxRunMs },
        ),
      remainingMs: () => context.getRemainingTimeInMillis(),
      log,
    },
    limit,
  );
}
