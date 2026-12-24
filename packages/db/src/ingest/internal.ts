import { DEAD_AFTER_NOT_FOUND_RUNS, type Finalize, type RunOutcome } from "@tallo/contracts";

/** Hashes per retirement reference lookup: larger is fewer D1 round trips, still a small SQL text. */
export const RETIRE_HASH_CHUNK = 500;

/** Equal as stored. JSON columns compare by value, since they come back parsed. */
export const same = (stored: unknown, next: unknown) =>
  stored === next ||
  (typeof next === "object" && next !== null && JSON.stringify(stored) === JSON.stringify(next));

/**
 * How the run ends for scheduling. A 404 streak that reaches the dead threshold (or a board already
 * dead and still failing) is `dead`; any other failure is `partial`.
 */
export function runOutcome(
  fin: Pick<Finalize, "listingComplete" | "boardNotFound">,
  before: { status: string; consecutiveFailures: number } | undefined,
): RunOutcome {
  if (fin.listingComplete) return "complete";
  const dead =
    before?.status === "dead" ||
    (fin.boardNotFound && (before?.consecutiveFailures ?? 0) + 1 >= DEAD_AFTER_NOT_FOUND_RUNS);
  return dead ? "dead" : "partial";
}
