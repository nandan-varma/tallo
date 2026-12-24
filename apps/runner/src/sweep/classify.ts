import { failureOf } from "@tallo/http";

export { parseRetryAfter } from "@tallo/http";

import type { Outcome } from "@tallo/collect";

/** The server's 409 when the run was reaped (lease lapsed) or already finished: not another run's hold. */
export const RUN_LAPSED_REASON = "run lapsed (409 not running)";
const NOT_RUNNING = /is not running/i;

/** The error's message, plus the API's `{"error": ...}` body when the HTTP client kept it on `data`. */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const body = (error as { data?: { error?: unknown } } | null)?.data?.error;
  return typeof body === "string" && !text.includes(body) ? `${text}: ${body}` : text;
}

/** What a finished board attempt means for the sweep. */
export type Verdict =
  | { kind: "ok" }
  | { kind: "retryable"; reason: string; retryAfterMs?: number; busy?: true; continuous?: true }
  | { kind: "refused"; host: string; retryAfterMs: number; reason: string }
  | { kind: "permanent"; reason: string };

function hostOf(error: unknown): string {
  const host = (error as { host?: unknown } | null)?.host;
  if (typeof host === "string" && host) return host;
  const url = (error as { url?: unknown } | null)?.url;
  if (typeof url === "string") {
    try {
      return new URL(url).host;
    } catch {
      // fall through
    }
  }
  return "";
}

function hostFromMessage(message: string): string {
  return /^([a-z0-9.-]+) (?:refused|is refusing) /i.exec(message)?.[1] ?? "";
}

/** A board that threw (ingest 503 'Database busy', 409 busy, network, or a bug). */
export function classifyError(error: unknown): Verdict {
  const message = error instanceof Error ? error.message : String(error);
  const text = errorText(error);
  const failure = failureOf(error);
  const after = failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs };
  const raw = error as {
    kind?: unknown;
    host?: unknown;
    breaker?: unknown;
    retryAfterMs?: unknown;
  } | null;
  const retryAfterMs =
    failure.retryAfterMs ?? (typeof raw?.retryAfterMs === "number" ? raw.retryAfterMs : undefined);
  const host = failure.host ?? (typeof raw?.host === "string" && raw.host ? raw.host : undefined);
  const fromBreaker = failure.breaker === true || raw?.breaker === true || host !== undefined;
  if (raw?.kind === "blocked" && retryAfterMs !== undefined && fromBreaker)
    return {
      kind: "refused",
      host: host ?? hostOf(error),
      retryAfterMs,
      reason: message.slice(0, 160),
    };
  if (failure.retryable) {
    if (failure.status === 409 && NOT_RUNNING.test(text))
      return { kind: "retryable", reason: RUN_LAPSED_REASON, ...after };
    return {
      kind: "retryable",
      reason:
        failure.status === 409
          ? "409 busy"
          : failure.status
            ? `HTTP ${failure.status}`
            : message.slice(0, 120),
      ...(failure.status === 409 ? { busy: true } : {}),
      ...after,
    };
  }
  // Validation and bugs: a retry would fail the same way.
  return { kind: "permanent", reason: message.slice(0, 160) };
}

/**
 * The engine turns most failures into a partial run with issues rather than a throw. A run that
 * finished its listing and details is ok; a board that does not exist, or answers in a shape the
 * platform cannot read, is permanent; everything else that did not finish is worth another try.
 */
export function classifyOutcome(outcome: Outcome): Verdict {
  if (outcome.notModified) return { kind: "ok" };
  if (outcome.listingComplete && outcome.detailsComplete) {
    // A complete listing with no postings that the platform does not vouch for is not proof the board is alive or
    // empty (the server treats it as a failed run). Never report it done or close anything on it.
    if (outcome.seenIds.length === 0 && !outcome.emptyIsAuthoritative)
      return { kind: "permanent", reason: "empty listing (not authoritative)" };
    return { kind: "ok" };
  }
  if (outcome.boardNotFound) return { kind: "permanent", reason: "404 board gone" };
  const issues = outcome.issues;
  const breaker = issues.find((i) => {
    const meta = i as { host?: unknown; breaker?: unknown };
    const fromBreaker =
      meta.breaker === true || (typeof meta.host === "string" && meta.host !== "");
    return i.retryAfterMs !== undefined && i.retryable !== true && fromBreaker;
  });
  if (breaker)
    return {
      kind: "refused",
      host: (breaker as { host?: string }).host ?? hostFromMessage(breaker.message),
      retryAfterMs: breaker.retryAfterMs!,
      reason: breaker.message.slice(0, 120),
    };
  const retry = issues.find((i) => i.retryable === true);
  if (retry) {
    const lapsed = retry.status === 409 && NOT_RUNNING.test(retry.message);
    const busy = retry.status === 409 && !lapsed;
    return {
      kind: "retryable",
      reason: lapsed ? RUN_LAPSED_REASON : retry.message.slice(0, 120),
      ...(busy ? { busy: true } : {}),
      ...(retry.retryAfterMs === undefined ? {} : { retryAfterMs: retry.retryAfterMs }),
    };
  }
  const permanent = (i: (typeof issues)[number]): Verdict => ({
    kind: "permanent",
    reason: `${i.code}: ${i.message.slice(0, 120)}`,
  });
  // Refused outright (not retryable, blocked by the egress guard, over budget): trying again changes nothing.
  const refused = issues.find(
    (i) => i.retryable === false || i.code === "blocked" || i.code === "budget",
  );
  if (refused) return permanent(refused);
  // A gap in the listing (a short page, a count that does not add up) is why the board did not finish, and the
  // next try may page through it; a note about one unreadable row (Workday's skipped posting) must not overrule it.
  const gap = issues.find((i) => i.code === "pagination");
  if (gap) return { kind: "retryable", reason: gap.message.slice(0, 120) };
  const schema = issues.find((i) => i.code === "schema");
  if (schema) return permanent(schema);
  // A progressing budget stop is a continuation, but never hides a breaker, Retry-After or listing issue,
  // and a stop with no progress is just an ordinary incomplete attempt.
  if (outcome.stoppedByBudget && outcome.progressed)
    return { kind: "retryable", reason: "board time budget", continuous: true };
  return {
    kind: "retryable",
    reason: issues[0]?.message.slice(0, 120) ?? "incomplete run",
  };
}
