import { createHash } from "node:crypto";

export const utcDate = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toISOString().slice(0, 10);

/** Deterministic per-day run id: a retried same-day dispatch is idempotent in the ingest API. */
export function runIdFor(sourceId: string, runDate: string): string {
  const hash = createHash("sha256").update(`${sourceId}|${runDate}`).digest("hex").slice(0, 24);
  return `aws-${runDate.replaceAll("-", "")}-${hash}`;
}

export const sourcePk = (sourceId: string) => `SOURCE#${sourceId}`;
export const sourceSk = "STATE";
export const runPk = (runId: string) => `RUN#${runId}`;
export const runSk = "META";
export const dedupePk = (sourceId: string) => `DEDUPE#${sourceId}`;
export const hostPk = (hostKey: string) => `HOST#${hostKey}`;
export const hostSk = "GATE";
export const dayPk = (date: string) => `DAY#${date}`;
export const daySk = "DISPATCH";

export const DEDUPE_TTL_SECONDS = 45 * 24 * 3600;
export const RUN_TTL_SECONDS = 90 * 24 * 3600;
