import { PREPARE_VERSION } from "@tallo/catalog";
import type {
  ApplyResult,
  CollectContext,
  CreateRun,
  Finalize,
  FinalizeResult,
  Issue,
  JobFacts,
  Json,
  Listing,
  RawPosting,
  SourceConfig,
  SyncResult,
  SyncRun,
} from "@tallo/contracts";
import { MAX_LISTED } from "@tallo/contracts";
import { createHttp, failureOf, type HostLimiter, HttpError } from "@tallo/http";
import { PostingGone, platformFor, SchemaError } from "@tallo/platforms";
import PQueue from "p-queue";
import { type Cpu, inThreadCpu } from "./cpu.ts";
import type { DetailCache } from "./detail-cache.ts";
import { createHeartbeat } from "./heartbeat.ts";
import { createPlatformLimiter, policyFor } from "./policy.ts";
import {
  meterCpu,
  meterIngest,
  newMeter,
  snapshot,
  type TimingMeter,
  type Timings,
  timed,
} from "./timings.ts";

/**
 * The write side of ingest, implemented over HTTP (`createHttpIngest`) by the Mac runner and the AWS canary. The
 * server side of every call is a `packages/db` ingest function.
 */
export interface Ingest {
  /**
   * Start a run once its board was listed. An unchanged board (or one with nothing to diff: a 304 or a failed
   * listing) is recorded finished in this one call; a changed board opens a running run and answers its changed ids,
   * finished later with `finalize`.
   */
  syncRun(input: SyncRun): Promise<SyncResult>;
  /**
   * Keep an open run's lease until the returned release is called: the hourly reaper only closes runs whose collector
   * went silent. `onLapse` hears of a failed renewal or a run the server no longer has running.
   */
  hold(runId: string, onLapse: (reason: string) => void): () => void;
  putJd(hash: string, gz: Uint8Array): Promise<unknown>;
  applyJobs(runId: string, jobs: JobFacts[], uploaded: string[]): Promise<ApplyResult>;
  finalize(runId: string, body: Finalize): Promise<FinalizeResult>;
}

export interface Log {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface EngineOptions {
  ingest: Ingest;
  log: Log;
  /** Per-host limiter shared across sources. Default: a private one that honors each platform's policy. */
  limiter?: HostLimiter;
  /** Injected in tests. */
  fetch?: typeof fetch;
  /** Injected in tests: backoff before a retry, so failure paths do not sleep. */
  retryDelay?: (attempt: number) => number;
  maxPostings?: number;
  /** Epoch seconds. Injected in tests; default: the wall clock. */
  now?: () => number;
  /** Parallel detail fetches. Default: the platform's policy concurrency. */
  detailConcurrency?: number;
  /** Where hashing, map and prepare run. Default: this thread. The runner passes a thread pool. */
  cpu?: Cpu;
  /** Largest response body a request may return. Default: the HTTP client's (64 MB). */
  maxResponseBytes?: number;
  /** Where to add timings. Default: a fresh meter whose snapshot is returned on the outcome. */
  meter?: TimingMeter;
  /**
   * Wall-clock span after which a run yields its slot: no new listing page or detail starts, and the run finalizes
   * partial keeping every applied posting. A run that applied postings after a complete listing is `progressed`
   * and the next run continues it at once. Default `MAX_RUN_MS`; the AWS canary passes what its Lambda has left.
   */
  maxRunMs?: number;
  /**
   * Source requests one run may make. Reaching it stops the run like the time limit, but never as progress: a run
   * that needs far more requests than its work explains is a loop or a changed source, not a slow board. Unset: the
   * listing has no cap (`maxPostings` and the time limit bound it) and the details phase may make
   * `DETAIL_REQUESTS_PER_POSTING` per changed posting.
   */
  maxRequests?: number;
  /** Raw details from earlier runs: a changed posting whose listing fingerprint is unchanged is re-mapped from it. */
  detailCache?: DetailCache;
}

export type Outcome = Finalize & {
  changed: number;
  /** Where the time went. */
  timings?: Timings;
  /** The run yielded at its time limit after progress; the sweep continues the same board next. */
  stoppedByBudget?: true;
  /** The server reported this run was already reaped/finished; the outcome is a retryable failure. */
  notApplied?: true;
};

/** Issues kept on the run row. */
export const ISSUE_CAP = 50;
/** A run yields its slot after six hours; the server reaps a silent run after 30 minutes (`SCHEDULE.leaseSeconds`). */
export const MAX_RUN_MS = 6 * 3_600_000;
/** Lease renewal interval: a sixth of the server's 30-minute lease, so a missed beat or two never loses it. */
export const HEARTBEAT_MS = 5 * 60_000;

/**
 * Requests the details phase may make per changed posting before the run stops at its cap. A detail is one or two
 * requests (inline retries are not counted), so only a loop or a changed source reaches it.
 */
export const DETAIL_REQUESTS_PER_POSTING = 10;

/** Postings with a bounded field reported per run: enough to see the pattern, not enough to hide other issues. */
const MAX_BOUND_REPORTS = 5;
const BATCH = 100;
const HASH_CHUNK = 200;
/** Upload batches waiting behind the one being applied; bounds memory while details keep fetching. */
const MAX_QUEUED = 2;

const clock = (options: { now?: () => number }) => options.now?.() ?? Math.floor(Date.now() / 1000);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The map and prepare versions a run maps with; the server re-maps a board whose stored one differs. */
const mapVersion = (platform: { version: number }) => `${platform.version}.${PREPARE_VERSION}`;

/**
 * The stored validator is only good for the code that produced the data it vouches for: a changed
 * platform `map` or catalog rule must list and re-map everything (details come from the detail cache when the
 * runner has one), so the versions are part of it. A validator from other versions is simply not sent.
 */
const validatorTag = (platform: { version: number }) => `${mapVersion(platform)}|`;
const rawValidator = (stored: string | null, platform: { version: number }) =>
  stored?.startsWith(validatorTag(platform))
    ? stored.slice(validatorTag(platform).length)
    : undefined;

/** Why a run stopped before its work was done. */
type Stop = "budget" | "cap" | "refused";

/** Source requests made by a run so far, and the cap they may reach (none while listing, unless set). */
interface Counter {
  requests: number;
  cap?: number;
}

/** The per-run limits, checked before each listing page and each detail starts. */
function limits(options: EngineOptions, startedAt: number, counter: Counter) {
  const deadlineMs = startedAt * 1000 + (options.maxRunMs ?? MAX_RUN_MS);
  return (): Stop | undefined => {
    if (counter.cap !== undefined && counter.requests >= counter.cap) return "cap";
    if (clock(options) * 1000 >= deadlineMs) return "budget";
    return undefined;
  };
}

/**
 * The request cap is `budget`: the sweep does not retry the board this pass. A listing or details phase cut at the
 * time limit records a `pagination` gap: the next attempt continues it, and a partial run always names why it stopped.
 */
const capIssue = (counter: Counter, phase: string): Issue => ({
  code: "budget",
  message: `${phase} stopped at the request cap (${counter.cap} requests)`,
});

function httpFor(
  source: SourceConfig,
  options: EngineOptions,
  counter: Counter,
  signal?: AbortSignal,
) {
  const platform = platformFor(source);
  const { meter } = options;
  return createHttp({
    ...(signal ? { signal } : {}),
    fetch: options.fetch,
    retryDelay: options.retryDelay,
    maxResponseBytes: options.maxResponseBytes,
    allowedHosts: platform.hosts,
    limiter: options.limiter ?? createPlatformLimiter(),
    onRequest: () => {
      counter.requests++;
      if (meter) meter.sourceRequests++;
    },
    ...(meter
      ? {
          onWait: (kind: "limiter" | "retry", ms: number) => {
            meter[kind === "limiter" ? "limiterWaitMs" : "retryWaitMs"] += ms;
          },
          onBytes: (n: number) => {
            meter.bytesIn += n;
          },
        }
      : {}),
  });
}

function lapsedOutcome(body: Finalize, result: FinalizeResult, changed: number): Outcome {
  const outcome: Outcome = { ...body, changed };
  if (result.applied === false && result.status === "partial") {
    return {
      ...outcome,
      listingComplete: false,
      detailsComplete: false,
      ...(body.progressed === undefined ? {} : { progressed: false }),
      notApplied: true,
      issues: [
        ...(body.issues ?? []),
        {
          code: "http" as const,
          message: "Run was no longer running when finalize arrived (reaped or already finished)",
          retryable: true,
        },
      ].slice(0, ISSUE_CAP),
    };
  }
  return result.progressed === undefined ? outcome : { ...outcome, progressed: result.progressed };
}

/** A finalize body for a run that proves nothing: no complete listing, no closures, no validator. */
const failedBody = (requests: number, finishedAt: number, issues: Issue[]): Finalize => ({
  seenIds: [],
  listingComplete: false,
  detailsComplete: false,
  emptyIsAuthoritative: false,
  requests,
  finishedAt,
  issues: issues.slice(0, ISSUE_CAP),
  boardNotFound: false,
  notModified: false,
});

/**
 * Record a run with no listing to diff (304, failed or stopped listing) in the one call that starts it. Only a replay
 * of a start whose answer was lost can find the run open; it is finalized the same way.
 */
async function finishOneShot(ingest: Ingest, run: CreateRun, body: Finalize): Promise<Outcome> {
  const { seenIds: _seen, ...finish } = body;
  const result = await ingest.syncRun({ run, finish });
  return lapsedOutcome(body, result.finalized ?? (await ingest.finalize(run.runId, body)), 0);
}

/** What the listing and diff left to do: the postings whose details must be fetched and applied. */
interface Plan {
  runId: string;
  source: SourceConfig;
  listed: number;
  seenIds: string[];
  listing: Listing;
  changed: { posting: RawPosting; hash: string }[];
}

/** Details-phase results. `offset` counts the changed postings started; they are always a prefix. */
interface Details {
  offset: number;
  issues: Issue[];
  detailsComplete: boolean;
  /** Listings whose posting the source no longer has: dropped from `seenIds`, so the posting closes as absent. */
  gone: string[];
  applied: number;
  /** Changed postings whose detail came from the detail cache, without a request. */
  cached: number;
  /** Changed postings tried and not applied (failed detail or prepare). */
  unapplied: string[];
  stop?: Stop;
}

/**
 * List the board and diff it. Returns the plan, or the finished outcome when the listing failed, stopped, answered
 * 304 or changed nothing: a run that did not list completely never closes anything.
 */
async function listAndDiff(
  options: EngineOptions,
  run: CreateRun,
  validator: string | undefined,
  counter: Counter,
  issues: Issue[],
  stopped: () => Stop | undefined,
): Promise<{ plan: Plan } | { finished: Outcome }> {
  const { ingest, log } = options;
  const { source } = run;
  const platform = platformFor(source);
  // `stopped` is checked between postings, but a listing can page for hours yielding nothing (Workday facet slices
  // that repeat postings already seen), so the time limit also aborts its requests.
  const deadline = new AbortController();
  const remainingMs =
    run.startedAt * 1000 + (options.maxRunMs ?? MAX_RUN_MS) - clock(options) * 1000;
  const timer = setTimeout(() => deadline.abort(), Math.max(0, remainingMs));
  timer.unref?.();
  const ctx: CollectContext = {
    http: httpFor(source, options, counter, deadline.signal),
    maxPostings: options.maxPostings ?? MAX_LISTED,
    record: (issue) => void issues.push(issue),
    ...(validator ? { validator } : {}),
  };

  const listed: RawPosting[] = [];
  const listIssueCount = issues.length;
  let listing: Listing = { complete: false, emptyIsAuthoritative: false };
  let stop: Stop | undefined;
  try {
    const gen = platform.list(source, ctx);
    for (;;) {
      stop = stopped();
      if (stop) {
        await gen.return({ complete: false, emptyIsAuthoritative: false });
        break;
      }
      const next = await timed(options.meter, "listMs", () => gen.next());
      if (next.done) {
        listing = next.value;
        break;
      }
      listed.push(next.value);
      if (listed.length >= ctx.maxPostings) {
        issues.push({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
        break;
      }
    }
  } catch (error) {
    // Only an aborted request is the time limit; a schema, blocked or 404 error keeps its own diagnosis.
    const aborted =
      deadline.signal.aborted &&
      ((error instanceof DOMException && error.name === "AbortError") ||
        (error instanceof HttpError && error.kind === "network"));
    if (aborted) stop = "budget";
    else return { finished: await listingFailed(error) };
  } finally {
    clearTimeout(timer);
  }
  // A platform that caught the aborted request itself (and recorded it as a search failure) still ran out of time.
  if (!stop && !listing.complete && deadline.signal.aborted) stop = "budget";

  async function listingFailed(error: unknown): Promise<Outcome> {
    // A redirect off the allowlist, or a request the guard refused, is `blocked`: the source did not
    // answer. Some boards redirect the cloud's requests to a generic page (community.workday.com) while
    // the same board answers the Mac, so a redirect says nothing about whether the board exists.
    const blocked =
      error instanceof HttpError && (error.kind === "redirect" || error.kind === "blocked");
    issues.push({
      code: blocked ? "blocked" : error instanceof SchemaError ? "schema" : "http",
      message: message(error),
      ...failureOf(error),
    });
    log.warn({ source: source.id, error: String(error) }, "listing failed");
    // A 404 on the very first request means the board does not exist; repeated ones mark it dead. A 404
    // later in pagination is a failed run on a board that exists, so it must not count. `requests` counts
    // HTTP hops, so any earlier request makes this false: the safe direction.
    const boardNotFound =
      error instanceof HttpError && counter.requests === 1 && error.status === 404;
    return finishOneShot(ingest, run, {
      ...failedBody(counter.requests, clock(options), issues),
      boardNotFound,
      validator: null,
    });
  }

  if (stop) {
    issues.push(
      stop === "cap"
        ? capIssue(counter, `Listing after ${listed.length} postings`)
        : {
            code: "pagination",
            message: `Listing stopped at the run time limit after ${listed.length} postings`,
          },
    );
    return {
      finished: await finishOneShot(ingest, run, {
        ...failedBody(counter.requests, clock(options), issues),
        validator: null,
      }),
    };
  }

  // A 304 is only legal for a validator we sent. It lists nothing and changes nothing: no diff, no details.
  if (listing.notModified) {
    if (!validator || listing.validator !== validator) {
      listing = { complete: false, emptyIsAuthoritative: false };
      issues.push({
        code: "http",
        message: "Listing answered 304 to a validator that was not sent",
      });
    } else {
      return {
        finished: await finishOneShot(ingest, run, {
          ...failedBody(counter.requests, clock(options), issues),
          listingComplete: listing.complete,
          detailsComplete: true,
          emptyIsAuthoritative: listing.emptyIsAuthoritative,
          notModified: true,
          validator: listing.validator ? `${validatorTag(platform)}${listing.validator}` : null,
          mapVersion: mapVersion(platform),
        }),
      };
    }
  }

  // A partial run must name a reason; a platform that returns an incomplete listing without recording one gets a
  // generic issue rather than a silent partial. An unproven empty listing is the server's other partial case.
  if (!listing.complete && issues.length === listIssueCount)
    issues.push({
      code: "pagination",
      message: "Listing ended incomplete without a recorded reason",
    });
  if (listing.complete && listed.length === 0 && !listing.emptyIsAuthoritative)
    issues.push({
      code: "pagination",
      message: "Listing is empty and the platform does not vouch for it",
    });

  // A complete, proven listing names every open posting: cached details of the others can go.
  if (listing.complete && (listed.length > 0 || listing.emptyIsAuthoritative) && platform.detail)
    options.detailCache?.retain(
      source.id,
      listed.map((p) => p.id),
    );

  // Which postings are new or changed? The fingerprint ignores volatile fields.
  const cpu = options.cpu ?? inThreadCpu;
  const chunks: RawPosting[][] = [];
  for (let i = 0; i < listed.length; i += HASH_CHUNK) chunks.push(listed.slice(i, i + HASH_CHUNK));
  const hashed = await Promise.all(
    chunks.map((chunk) =>
      cpu.hashes(
        source,
        chunk.map((p) => p.listing),
      ),
    ),
  );
  const hashes = new Map<string, string>();
  for (const [c, chunk] of chunks.entries())
    for (const [i, posting] of chunk.entries()) hashes.set(posting.id, hashed[c]![i]!);
  const postings = listed.map((p) => ({ id: p.id, hash: hashes.get(p.id)! }));
  const finish = {
    listingComplete: listing.complete,
    // No posting is fetched when nothing changed, so there is no detail to have failed.
    detailsComplete: true,
    emptyIsAuthoritative: listing.emptyIsAuthoritative,
    requests: counter.requests,
    finishedAt: clock(options),
    issues: issues.slice(0, ISSUE_CAP),
    boardNotFound: false,
    notModified: false,
    validator: listing.validator ? `${validatorTag(platform)}${listing.validator}` : null,
    mapVersion: mapVersion(platform),
  };
  const result = await ingest.syncRun({ run, postings, finish });
  if (result.finalized) {
    log.info(
      { source: source.id, listed: listed.length, changed: 0, requests: counter.requests },
      "synced",
    );
    return {
      finished: lapsedOutcome(
        { ...finish, seenIds: postings.map((p) => p.id) },
        result.finalized,
        0,
      ),
    };
  }
  const changedIds = new Set(result.changed);
  return {
    plan: {
      runId: run.runId,
      source,
      listed: listed.length,
      seenIds: listed.map((p) => p.id),
      listing,
      changed: listed
        .filter((p) => changedIds.has(p.id))
        .map((posting) => ({ posting, hash: hashes.get(posting.id)! })),
    },
  };
}

/**
 * Fetch, map and prepare the changed postings, then upload their descriptions and apply the jobs in batches, so
 * uploading overlaps fetching. `stopped` is checked before each posting starts: once it answers, no new posting
 * starts. A host breaker refusal stops the rest the same way. Throws when an upload or apply fails.
 */
async function fetchDetails(
  options: EngineOptions,
  plan: Plan,
  counter: Counter,
  issues: Issue[],
  stopped: () => Stop | undefined,
): Promise<Details> {
  const { ingest } = options;
  const platform = platformFor(plan.source);
  const gone: string[] = [];
  const unapplied: string[] = [];
  let detailsComplete = true;
  const ctx: CollectContext = {
    http: httpFor(plan.source, options, counter),
    maxPostings: options.maxPostings ?? MAX_LISTED,
    record: (issue) => void issues.push(issue),
  };
  const cpu = options.cpu ?? inThreadCpu;
  const ready: { facts: JobFacts; jd: Uint8Array }[] = [];
  const uploads = new PQueue({ concurrency: 8 });
  // Batches are applied one at a time, in order; at most MAX_QUEUED wait, which bounds memory.
  let applying: Promise<void> = Promise.resolve();
  let queued = 0;
  let applied = 0;
  let failure: { error: unknown } | undefined;
  const send = async (batch: { facts: JobFacts; jd: Uint8Array }[]) => {
    // Apply first: the server skips and reports the postings whose description it does not hold, so a
    // description it already has costs no existence check. Only the missing ones are uploaded and re-sent.
    let result = await ingest.applyJobs(
      plan.runId,
      batch.map((p) => p.facts),
      [],
    );
    let nowApplied = result.applied;
    const invalid = [...result.invalid];
    if (result.missingBlobs.length) {
      const missing = new Set(result.missingBlobs);
      const byHash = new Map(batch.map((p) => [p.facts.jdHash, p.jd]));
      await Promise.all(
        [...missing].map((hash) =>
          uploads.add(() => {
            const jd = byHash.get(hash);
            if (jd === undefined) throw new Error(`No description in batch for hash ${hash}`);
            return ingest.putJd(hash, jd);
          }),
        ),
      );
      result = await ingest.applyJobs(
        plan.runId,
        batch.filter((p) => missing.has(p.facts.jdHash)).map((p) => p.facts),
        [...missing],
      );
      nowApplied += result.applied;
      // Rows invalid in the first pass were already reported; only new ones count here.
      invalid.push(
        ...result.invalid.filter((b) => !invalid.some((i) => i.postingId === b.postingId)),
      );
    }
    applied += nowApplied;
    for (const bad of invalid) {
      detailsComplete = false;
      unapplied.push(bad.postingId);
      issues.push({ code: "schema", message: bad.reason.slice(0, 500), postingId: bad.postingId });
    }
    if (result.missingBlobs.length)
      throw new Error(`Server still missing ${result.missingBlobs.length} blobs`);
  };
  const enqueue = async (batch: { facts: JobFacts; jd: Uint8Array }[]) => {
    queued++;
    applying = applying.then(async () => {
      try {
        if (!failure) await send(batch);
      } catch (error) {
        failure = { error };
      } finally {
        queued--;
      }
    });
    if (queued > MAX_QUEUED) await applying;
  };

  // A cached detail under the same listing hash is what the source would answer again: no request.
  const cache = options.detailCache;
  const detailOf = async (
    posting: RawPosting,
    key: string,
    detailFn: NonNullable<typeof platform.detail>,
  ): Promise<Json | undefined> => {
    const cached = await cache?.get(plan.source.id, posting.id, key);
    if (cached !== undefined) {
      cacheHits++;
      return cached;
    }
    const detail = await timed(options.meter, "detailMs", () =>
      detailFn(plan.source, posting, ctx),
    );
    if (detail !== undefined) await cache?.set(plan.source.id, posting.id, key, detail);
    return detail;
  };
  let cacheHits = 0;
  let started = 0;
  let finished = 0;
  let boundedReports = 0;
  let stop: Stop | undefined;
  const beat = createHeartbeat(options.log, { source: plan.source.id }, plan.changed.length);
  const queue = new PQueue({
    concurrency: options.detailConcurrency ?? policyFor(platform.id).concurrency,
  });
  await Promise.all(
    plan.changed.map(({ posting, hash }) =>
      queue.add(async () => {
        stop ??= stopped();
        if (stop || failure) return;
        started++;
        try {
          const detailFn = platform.detail;
          const full = detailFn
            ? { ...posting, detail: await detailOf(posting, hash, detailFn) }
            : posting;
          const done = await cpu.prepare(plan.source, full, hash);
          ready.push({ facts: done.facts, jd: done.jd });
          // A bounded field is not a failed posting: report the first few, never fail the batch.
          if (done.notes?.length && boundedReports++ < MAX_BOUND_REPORTS)
            issues.push({
              code: "schema",
              message: done.notes.join("; ").slice(0, 500),
              postingId: posting.id,
            });
        } catch (error) {
          // A posting the source no longer has is not a failed detail: drop it from the listing and keep going,
          // so one stale id cannot make a whole board partial (and unfinishable).
          if (error instanceof PostingGone) {
            gone.push(posting.id);
            issues.push({ code: "gone", message: message(error), postingId: posting.id });
          } else {
            detailsComplete = false;
            unapplied.push(posting.id);
            const failed = failureOf(error);
            // A host breaker or refusal stops the remaining details: finish fast instead of queuing through the gap.
            if (
              failed.breaker === true ||
              (error instanceof HttpError &&
                error.kind === "blocked" &&
                failed.retryAfterMs !== undefined)
            )
              stop ??= "refused";
            issues.push({
              code: "detail",
              message: message(error),
              postingId: posting.id,
              ...failed,
            });
          }
        }
        beat(++finished);
        if (ready.length >= BATCH) await enqueue(ready.splice(0, BATCH));
      }),
    ),
  );
  if (ready.length) await enqueue(ready.splice(0));
  await applying;
  if (failure) throw failure.error;
  return {
    offset: started,
    issues,
    detailsComplete,
    gone,
    applied,
    cached: cacheHits,
    unapplied,
    // A refusal always stops the run, even on the last posting; a limit only matters if it left postings unstarted.
    ...(stop === "refused" || (stop && started < plan.changed.length) ? { stop } : {}),
  };
}

/** Finalize after every changed posting was attempted: the only path that can close postings. */
async function complete(
  options: EngineOptions,
  plan: Plan,
  details: Details,
  counter: Counter,
): Promise<Outcome> {
  const gone = new Set(details.gone);
  const body: Finalize = {
    seenIds: gone.size ? plan.seenIds.filter((id) => !gone.has(id)) : plan.seenIds,
    listingComplete: plan.listing.complete,
    detailsComplete: details.detailsComplete,
    emptyIsAuthoritative: plan.listing.emptyIsAuthoritative,
    requests: counter.requests,
    finishedAt: clock(options),
    issues: details.issues.slice(0, ISSUE_CAP),
    boardNotFound: false,
    notModified: plan.listing.notModified === true,
    validator: plan.listing.validator
      ? `${validatorTag(platformFor(plan.source))}${plan.listing.validator}`
      : null,
    mapVersion: mapVersion(platformFor(plan.source)),
    ...(details.unapplied.length ? { unappliedIds: details.unapplied } : {}),
  };
  const result = await options.ingest.finalize(plan.runId, body);
  options.log.info(
    {
      source: plan.source.id,
      listed: plan.listed,
      changed: plan.changed.length,
      cached: details.cached,
      detailsComplete: details.detailsComplete,
      requests: counter.requests,
      ...(options.meter ? { timings: snapshot(options.meter) } : {}),
    },
    "synced",
  );
  return lapsedOutcome(body, result, plan.changed.length);
}

/**
 * Finalize a run whose details stopped early. It never closes jobs (no listing completeness, no seen ids) and keeps
 * every applied posting. Yielding at the time limit after applying postings from a complete listing is `progressed`:
 * the next run continues at once instead of backing off.
 */
async function finishStopped(
  options: EngineOptions,
  plan: Plan,
  details: Details & { stop: Stop },
  counter: Counter,
): Promise<Outcome> {
  const progressed = details.stop === "budget" && details.applied > 0 && plan.listing.complete;
  const issues =
    details.stop === "cap"
      ? [...details.issues, capIssue(counter, "Details")]
      : details.stop === "budget"
        ? [
            ...details.issues,
            {
              code: "pagination" as const,
              message: `Details stopped at the run time limit after ${details.offset} of ${plan.changed.length} postings`,
            },
          ]
        : details.issues;
  const body: Finalize = {
    ...failedBody(counter.requests, clock(options), issues),
    ...(progressed ? { progressed: true } : {}),
  };
  const outcome = lapsedOutcome(body, await options.ingest.finalize(plan.runId, body), 0);
  options.log.warn(
    {
      source: plan.source.id,
      listed: plan.listed,
      changed: plan.changed.length,
      started: details.offset,
      applied: details.applied,
      stop: details.stop,
      progressed,
      requests: counter.requests,
      ...(options.meter ? { timings: snapshot(options.meter) } : {}),
    },
    "detail phase stopped early",
  );
  return progressed && outcome.progressed === true && !outcome.notApplied
    ? { ...outcome, stoppedByBudget: true }
    : outcome;
}

/**
 * One source, one run, start to finish: list, start the run with its diff (an unchanged board ends there), fetch
 * details for what changed under the run's lease, upload, finalize. Every path records the run; only a complete
 * listing with every detail attempted may close postings. `validator` is the one the board stored (from the source
 * list or the claim): a listing may answer 304 to it.
 */
export async function collectSource(
  source: SourceConfig,
  meta: RunMeta,
  base: EngineOptions,
): Promise<Outcome> {
  const meter = base.meter ?? newMeter();
  const options: EngineOptions = {
    ...base,
    meter,
    ingest: meterIngest(base.ingest, meter),
    cpu: meterCpu(base.cpu ?? inThreadCpu, meter),
  };
  const outcome = await collectMetered(source, meta, options);
  return { ...outcome, timings: snapshot(meter) };
}

export interface RunMeta {
  runId: string;
  runnerId: string;
  version: string;
  validator: string | null;
}

async function collectMetered(
  source: SourceConfig,
  meta: RunMeta,
  options: EngineOptions,
): Promise<Outcome> {
  const startedAt = clock(options);
  const counter: Counter = {
    requests: 0,
    ...(options.maxRequests === undefined ? {} : { cap: options.maxRequests }),
  };
  const issues: Issue[] = [];
  const stopped = limits(options, startedAt, counter);
  const create: CreateRun = {
    runId: meta.runId,
    source,
    runnerId: meta.runnerId,
    collectorVersion: meta.version,
    startedAt,
  };
  const listed = await listAndDiff(
    options,
    create,
    rawValidator(meta.validator, platformFor(source)),
    counter,
    issues,
    stopped,
  );
  if ("finished" in listed) return listed.finished;
  const { plan } = listed;
  const release = options.ingest.hold(meta.runId, (reason) =>
    options.log.warn({ source: source.id, runId: meta.runId, reason }, "lease lapsed"),
  );
  try {
    counter.cap ??= counter.requests + DETAIL_REQUESTS_PER_POSTING * plan.changed.length;
    let details: Details;
    try {
      details = await fetchDetails(options, plan, counter, issues, stopped);
    } catch (error) {
      options.log.error({ source: source.id, error: String(error) }, "upload failed");
      const body = failedBody(counter.requests, clock(options), [
        ...issues,
        { code: "http" as const, message: `Upload failed: ${message(error)}`, ...failureOf(error) },
      ]);
      return lapsedOutcome(body, await options.ingest.finalize(plan.runId, body), 0);
    }
    const { stop } = details;
    if (stop) return await finishStopped(options, plan, { ...details, stop }, counter);
    return await complete(options, plan, details, counter);
  } finally {
    release();
  }
}
