import { PREPARE_VERSION } from "@tallo/catalog";
import type {
  ApplyResult,
  CollectContext,
  CreateRun,
  Finalize,
  FinalizeResult,
  Issue,
  JobFacts,
  Listing,
  RawPosting,
  SourceConfig,
  StartedRun,
} from "@tallo/contracts";
import { createHttp, failureOf, type HostLimiter, HttpError } from "@tallo/http";
import { PostingGone, platformFor, SchemaError } from "@tallo/platforms";
import PQueue from "p-queue";
import { type Cpu, inThreadCpu } from "./cpu.ts";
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
 * The write side of ingest. The runner implements it over HTTP; the Worker implements it over the
 * D1 and R2 bindings. Both call the same `packages/db` ingest functions on the server side.
 */
export interface Ingest {
  startRun(run: CreateRun): Promise<StartedRun>;
  diff(runId: string, postings: { id: string; hash: string }[]): Promise<string[]>;
  /**
   * Diff, and when no posting changed also finalize with `finish` (as `finalize` would, plus the diffed ids
   * as `seenIds`). Required on both adapters; large listings use the separate diff endpoint.
   */
  diffOrFinish(
    runId: string,
    postings: { id: string; hash: string }[],
    finish: Omit<Finalize, "seenIds">,
  ): Promise<{ changed: string[]; finalized?: FinalizeResult }>;
  missingBlobs(hashes: string[]): Promise<string[]>;
  putJd(hash: string, gz: Uint8Array): Promise<unknown>;
  applyJobs(runId: string, jobs: JobFacts[], uploaded?: string[]): Promise<ApplyResult>;
  finalize(runId: string, body: Finalize): Promise<FinalizeResult>;
}

/** Short-lived bytes that carry work between slices (R2 in the Worker, a Map in the runner). */
export interface Scratch {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

export interface Log {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface EngineOptions {
  ingest: Ingest;
  scratch: Scratch;
  log: Log;
  /** Per-host limiter shared across sources. Default: a private one that honors each platform's policy. */
  limiter?: HostLimiter;
  /** Injected in tests. */
  fetch?: typeof fetch;
  /** Injected in tests: backoff before a retry, so failure paths do not sleep. */
  retryDelay?: (attempt: number) => number;
  maxPostings?: number;
  /** Epoch seconds. Injected in tests and by the Worker; default: the wall clock. */
  now?: () => number;
  /** Parallel detail fetches. Default: the platform's policy concurrency. */
  detailConcurrency?: number;
  /** Where hashing, map and prepare run. Default: this thread. The runner passes a thread pool. */
  cpu?: Cpu;
  /** Largest response body a request may return. Default: the HTTP client's (64 MB). The Worker lowers it. */
  maxResponseBytes?: number;
  /** Where to add timings. Set by `collectSource`; the Worker's sliced path leaves it unset and pays nothing. */
  meter?: TimingMeter;
  /**
   * Optional evidence sink for every changed posting after map and prepare (the AWS data lake uses it
   * to write lossless raw postings + facts without changing the ingest behaviour). Must not throw.
   */
  onPrepared?: (source: SourceConfig, entry: PreparedEvidence) => void;
}

/** One changed posting's raw JSON and catalog facts, handed to `onPrepared`. */
export interface PreparedEvidence {
  postingId: string;
  hash: string;
  raw: string;
  facts: JobFacts;
}

/** What `begin` decided: the listing, the diff and the work that remains. Immutable once written. */
export interface Plan {
  runId: string;
  source: SourceConfig;
  runnerId: string;
  version: string;
  startedAt: number;
  listed: number;
  seenIds: string[];
  listing: Listing;
  changed: { posting: RawPosting; hash: string }[];
}

/** Counters and results carried from one slice to the next. Small enough for a queue message. */
export interface Progress {
  /** Index into `plan.changed` of the next posting to fetch. */
  offset: number;
  requests: number;
  issues: Issue[];
  detailsComplete: boolean;
  /** Listings whose posting the source no longer has: dropped from `seenIds`, so the posting closes as absent. */
  gone: string[];
}

/** What `advance` returns: the updated progress counters for the next slice or `complete`. */
export type Advanced = Progress;

export type Outcome = Finalize & {
  changed: number;
  /** Where the time went; set by `collectSource` (the runner), absent on the Worker's sliced path. */
  timings?: Timings;
};

/** Issues kept on the run row. */
export const ISSUE_CAP = 50;

/** Postings with a bounded field reported per slice: enough to see the pattern, not enough to hide other issues. */
const MAX_BOUND_REPORTS = 5;
const BATCH = 100;
const clock = (options: { now?: () => number }) => options.now?.() ?? Math.floor(Date.now() / 1000);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const emptyProgress = (): Progress => ({
  offset: 0,
  requests: 0,
  issues: [],
  detailsComplete: true,
  gone: [],
});

/**
 * The stored validator is only good for the code that produced the data it vouches for: a changed
 * platform `map` or catalog rule must re-fetch everything (CLAUDE.md rule 7), so the versions are
 * part of it. A validator from other versions is simply not sent.
 */
/** The most postings the diff routes take (the wire schema caps a diff body). */
const DIFF_MAX = 50_000;

const validatorTag = (platform: { version: number }) => `${platform.version}.${PREPARE_VERSION}|`;
const rawValidator = (stored: string | null, platform: { version: number }) =>
  stored?.startsWith(validatorTag(platform))
    ? stored.slice(validatorTag(platform).length)
    : undefined;

export const planKey = (runId: string) => `work/${runId}/plan.json`;

export async function savePlan(scratch: Scratch, plan: Plan): Promise<void> {
  await scratch.put(planKey(plan.runId), new TextEncoder().encode(JSON.stringify(plan)));
}

export async function loadPlan(scratch: Scratch, runId: string): Promise<Plan> {
  const bytes = await scratch.get(planKey(runId));
  if (!bytes) throw new Error(`No plan stored for run ${runId}`);
  return JSON.parse(new TextDecoder().decode(bytes)) as Plan;
}

function httpFor(source: SourceConfig, options: EngineOptions, counter: { requests: number }) {
  const platform = platformFor(source);
  const { meter } = options;
  return createHttp({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.retryDelay ? { retryDelay: options.retryDelay } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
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

/** Write the run's final body, closing it. Defaults describe a failed run: nothing complete, nothing inferred. */
async function finishRun(
  ingest: Ingest,
  runId: string,
  body: Finalize,
  changed = 0,
): Promise<Outcome> {
  await ingest.finalize(runId, body);
  return { ...body, changed };
}

/**
 * Start the run and list the board. Returns the plan (listing and diff) with fresh progress, or,
 * when the listing failed, the finished outcome: a failed run never closes anything.
 */
export async function begin(
  options: EngineOptions,
  meta: {
    runId: string;
    source: SourceConfig;
    runnerId: string;
    version: string;
    startedAt: number;
  },
): Promise<{ plan: Plan; progress: Progress } | { finished: Outcome }> {
  const { ingest, log } = options;
  const { runId, source } = meta;
  const platform = platformFor(source);
  const counter = { requests: 0 };
  const issues: Issue[] = [];
  const http = httpFor(source, options, counter);
  const started = await ingest.startRun({
    runId,
    source,
    runnerId: meta.runnerId,
    collectorVersion: meta.version,
    startedAt: meta.startedAt,
  });
  const validator = rawValidator(started?.validator ?? null, platform);
  const ctx: CollectContext = {
    http,
    maxPostings: options.maxPostings ?? 200_000,
    record: (issue) => void issues.push(issue),
    ...(validator ? { validator } : {}),
  };

  // 1. List. Any failure is a failed run: nothing is inferred about closures.
  const listed: RawPosting[] = [];
  let listing: Listing = { complete: false, emptyIsAuthoritative: false };
  try {
    const gen = platform.list(source, ctx);
    for (;;) {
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
    // A 404 on the first request means the board does not exist; repeated ones mark it dead.
    // A 404 later in pagination is a failed run on a board that exists, so it must not count.
    // `requests` counts HTTP hops (retries of one hop are not counted), so any earlier request
    // makes this false. That is the safe direction: a board is only marked dead on a 404 that
    // was the very first request.
    const boardNotFound =
      error instanceof HttpError && counter.requests === 1 && error.status === 404;
    const finished = await finishRun(ingest, runId, {
      seenIds: [],
      listingComplete: false,
      detailsComplete: false,
      emptyIsAuthoritative: false,
      requests: counter.requests,
      finishedAt: clock(options),
      issues: issues.slice(0, ISSUE_CAP),
      boardNotFound,
      notModified: false,
    });
    return { finished };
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
        plan: {
          runId,
          source,
          runnerId: meta.runnerId,
          version: meta.version,
          startedAt: meta.startedAt,
          listed: 0,
          seenIds: [],
          listing,
          changed: [],
        },
        progress: {
          ...emptyProgress(),
          requests: counter.requests,
          issues: issues.slice(0, ISSUE_CAP),
        },
      };
    }
  }

  // 2. Which postings are new or changed? The fingerprint ignores volatile fields.
  const cpu = options.cpu ?? inThreadCpu;
  const hashes = new Map<string, string>();
  const HASH_CHUNK = 200;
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
  };
  let changedIds: Set<string>;
  if (postings.length <= DIFF_MAX) {
    const result = await ingest.diffOrFinish(runId, postings, finish);
    changedIds = new Set(result.changed);
    if (result.finalized) {
      log.info(
        { source: source.id, listed: listed.length, changed: 0, requests: counter.requests },
        "synced",
      );
      return {
        finished: { ...finish, seenIds: postings.map((p) => p.id), changed: 0 },
      };
    }
  } else changedIds = new Set(await ingest.diff(runId, postings));
  const changed = listed
    .filter((p) => changedIds.has(p.id))
    .map((posting) => ({ posting, hash: hashes.get(posting.id)! }));

  const plan: Plan = {
    runId,
    source,
    runnerId: meta.runnerId,
    version: meta.version,
    startedAt: meta.startedAt,
    listed: listed.length,
    seenIds: listed.map((p) => p.id),
    listing,
    changed,
  };
  return {
    plan,
    progress: {
      ...emptyProgress(),
      requests: counter.requests,
      issues: issues.slice(0, ISSUE_CAP),
    },
  };
}

/**
 * Fetch, map and prepare the changed postings from `progress.offset`, then upload their
 * descriptions and apply the jobs. `stop` is checked before each
 * posting starts: once it returns true no new posting starts, and the returned offset says where
 * the next slice resumes. Postings are started in order, so the started ones are a prefix.
 * Throws when the upload or apply fails; the caller leaves the run running (the reaper closes it).
 */
export async function advance(
  options: EngineOptions,
  plan: Plan,
  progress: Progress,
  stop: () => boolean = () => false,
): Promise<Advanced> {
  const { ingest } = options;
  const platform = platformFor(plan.source);
  const counter = { requests: progress.requests };
  const issues = [...progress.issues];
  const gone = [...progress.gone];
  let detailsComplete = progress.detailsComplete;
  const http = httpFor(plan.source, options, counter);
  const ctx: CollectContext = {
    http,
    maxPostings: options.maxPostings ?? 200_000,
    record: (issue) => void issues.push(issue),
  };

  // 3. Details only for changed postings, then map and prepare (on the cpu hook).
  // 4. Upload and apply as postings are ready, in batches, so uploading overlaps fetching.
  const cpu = options.cpu ?? inThreadCpu;
  const ready: { facts: JobFacts; jd: Uint8Array }[] = [];
  const uploads = new PQueue({ concurrency: 8 });
  // Batches are applied one at a time, in order; at most MAX_QUEUED wait, which bounds memory.
  let applied: Promise<void> = Promise.resolve();
  let queued = 0;
  let failure: { error: unknown } | undefined;
  const MAX_QUEUED = 2;
  const send = async (batch: { facts: JobFacts; jd: Uint8Array }[]) => {
    // Apply first: the server skips and reports the postings whose description it does not hold, so a
    // description it already has costs no existence check. Only the missing ones are uploaded and re-sent.
    let result = await ingest.applyJobs(
      plan.runId,
      batch.map((p) => p.facts),
      [],
    );
    const invalid = [...result.invalid];
    if (result.missingBlobs.length) {
      const missing = new Set(result.missingBlobs);
      const byHash = new Map(batch.map((p) => [p.facts.jdHash, p.jd]));
      await Promise.all(
        [...missing].map((hash) => uploads.add(() => ingest.putJd(hash, byHash.get(hash)!))),
      );
      result = await ingest.applyJobs(
        plan.runId,
        batch.filter((p) => missing.has(p.facts.jdHash)).map((p) => p.facts),
        [...missing],
      );
      // Rows invalid in the first pass were already reported; only new ones count here.
      invalid.push(
        ...result.invalid.filter((b) => !invalid.some((i) => i.postingId === b.postingId)),
      );
    }
    for (const bad of invalid) {
      detailsComplete = false;
      issues.push({ code: "schema", message: bad.reason.slice(0, 500), postingId: bad.postingId });
    }
    if (result.missingBlobs.length)
      throw new Error(`Server still missing ${result.missingBlobs.length} blobs`);
  };
  const enqueue = async (batch: { facts: JobFacts; jd: Uint8Array }[]) => {
    queued++;
    applied = applied.then(async () => {
      try {
        if (!failure) await send(batch);
      } catch (error) {
        failure = { error };
      } finally {
        queued--;
      }
    });
    if (queued > MAX_QUEUED) await applied;
  };

  let started = 0;
  let finished = 0;
  let boundedReports = 0;
  const beat = createHeartbeat(
    options.log,
    { source: plan.source.id },
    plan.changed.length - progress.offset,
  );
  const queue = new PQueue({
    concurrency: options.detailConcurrency ?? policyFor(platform.id).concurrency,
  });
  await Promise.all(
    plan.changed.slice(progress.offset).map(({ posting, hash }) =>
      queue.add(async () => {
        if (stop() || failure) return;
        started++;
        try {
          const full = platform.detail
            ? {
                ...posting,
                detail: await timed(options.meter, "detailMs", () =>
                  platform.detail!(plan.source, posting, ctx),
                ),
              }
            : posting;
          const done = await cpu.prepare(plan.source, full, hash);
          // Raw evidence is only serialized for a consumer such as the AWS lake; ordinary ingest skips it.
          if (options.onPrepared) {
            options.onPrepared(plan.source, {
              postingId: posting.id,
              hash,
              raw: JSON.stringify(full),
              facts: done.facts,
            });
          }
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
            issues.push({
              code: "detail",
              message: message(error),
              postingId: posting.id,
              ...failureOf(error),
            });
          }
        }
        beat(++finished);
        if (ready.length >= BATCH) await enqueue(ready.splice(0, BATCH));
      }),
    ),
  );
  if (ready.length) await enqueue(ready.splice(0));
  await applied;
  if (failure) throw failure.error;

  const offset = progress.offset + started;
  return {
    offset,
    requests: counter.requests,
    issues: issues.slice(0, ISSUE_CAP),
    detailsComplete,
    gone,
  };
}

/**
 * Close the run once every changed posting has been attempted. `planStored` says whether a plan was
 * written to scratch (a run that finished in its first slice never wrote one, so there is nothing to delete).
 */
export async function complete(
  options: EngineOptions,
  plan: Plan,
  progress: Advanced,
  { planStored = true }: { planStored?: boolean } = {},
): Promise<Outcome> {
  if (progress.offset < plan.changed.length)
    throw new Error(`Run ${plan.runId} has ${plan.changed.length - progress.offset} postings left`);
  const gone = new Set(progress.gone);
  const body: Finalize = {
    seenIds: gone.size ? plan.seenIds.filter((id) => !gone.has(id)) : plan.seenIds,
    listingComplete: plan.listing.complete,
    detailsComplete: progress.detailsComplete,
    emptyIsAuthoritative: plan.listing.emptyIsAuthoritative,
    requests: progress.requests,
    finishedAt: clock(options),
    issues: progress.issues.slice(0, ISSUE_CAP),
    boardNotFound: false,
    notModified: plan.listing.notModified === true,
    validator: plan.listing.validator
      ? `${validatorTag(platformFor(plan.source))}${plan.listing.validator}`
      : null,
  };
  const outcome = await finishRun(options.ingest, plan.runId, body, plan.changed.length);
  if (planStored) await options.scratch.delete(planKey(plan.runId));
  options.log.info(
    {
      source: plan.source.id,
      listed: plan.listed,
      changed: plan.changed.length,
      detailsComplete: progress.detailsComplete,
      requests: progress.requests,
      ...(options.meter ? { timings: snapshot(options.meter) } : {}),
    },
    "synced",
  );
  return outcome;
}

/**
 * One source, one run, start to finish in this process (the runner's path). The Worker drives
 * begin, advance and complete across invocations instead.
 */
export async function collectSource(
  source: SourceConfig,
  meta: { runId: string; runnerId: string; version: string },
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

async function collectMetered(
  source: SourceConfig,
  meta: { runId: string; runnerId: string; version: string },
  options: EngineOptions,
): Promise<Outcome> {
  const begun = await begin(options, { ...meta, source, startedAt: clock(options) });
  if ("finished" in begun) return begun.finished;
  const { plan } = begun;
  try {
    const progress = await advance(options, plan, begun.progress);
    return await complete(options, plan, progress, { planStored: false });
  } catch (error) {
    options.log.error({ source: source.id, error: String(error) }, "upload failed");
    return finishRun(options.ingest, plan.runId, {
      seenIds: [],
      listingComplete: false,
      detailsComplete: false,
      emptyIsAuthoritative: false,
      requests: begun.progress.requests,
      finishedAt: clock(options),
      issues: [
        ...begun.progress.issues,
        { code: "http" as const, message: `Upload failed: ${message(error)}`, ...failureOf(error) },
      ].slice(0, ISSUE_CAP),
      boardNotFound: false,
      notModified: false,
    });
  }
}
