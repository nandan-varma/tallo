import {
  type Advanced,
  advance,
  batchedGate,
  begin,
  type CollectMessage,
  complete,
  type EngineOptions,
  finishPartial,
  gatedLimiter,
  type Ingest,
  loadPlan,
  type Outcome,
  type Plan,
  type Progress,
  policyForHost,
  type Scratch,
  savePlan,
} from "@tallo/collect";
import { needsLocalEgress } from "@tallo/contracts";
import type { BlobStore, Db } from "@tallo/db";
import {
  applyJobs,
  claimDue,
  claimSources,
  deferBusy,
  diff,
  diffOrFinish,
  finalize,
  IngestError,
  jdKey,
  sourceConfig,
  startRun,
  syncRun,
} from "@tallo/db";
import { createHostLimiter, type HostLimiter, podKey } from "@tallo/http";

/**
 * Defaults for the knobs wrangler.json sets as variables. A posting costs a few subrequests
 * (its detail, the ingest description lookups/upload), so a slice of 100 postings stays well
 * under the budget even before the budget check runs.
 */
export const DEFAULT_SLICE_SUBREQUESTS = 800;
const SLICE_POSTINGS = 100;
export const DEFAULT_SLICE_MS = 5 * 60_000;
export const DEFAULT_BATCH = 40;
/**
 * Largest response body the Worker reads. A 128 MB isolate holds a body several times over while parsing it, so
 * the cloud collector refuses bigger ones (the Mac runner keeps the client's default).
 */
export const WORKER_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface CollectEnv {
  db: Db;
  blobs: BlobStore;
  /** The `tallo-collect` producer binding (or a fake in tests). */
  queue: {
    send(body: CollectMessage): Promise<unknown>;
    sendBatch(messages: { body: CollectMessage }[]): Promise<unknown>;
  };
  /**
   * Reserve `count` consecutive start slots for a host in one call; resolves with how long to wait
   * (ms) for the first. Backed by the HostGate DO.
   */
  reserve: (host: string, gapMs: number, count: number) => Promise<number>;
  /** Kill switch for the cron: when false it claims and enqueues nothing. Named collection ignores it. */
  enabled: boolean;
  sliceSubrequests: number;
  sliceMs: number;
  version: string;
  log: (line: Record<string, unknown>) => void;
  /** Injected in tests; production uses the global fetch. */
  fetch?: typeof fetch;
  now?: () => number;
}

const nowMs = (env: CollectEnv) => env.now?.() ?? Date.now();
const nowSeconds = (env: CollectEnv) => Math.floor(nowMs(env) / 1000);

/** The write side of ingest over the D1 and R2 bindings: the same functions the HTTP routes call. */
function directIngest(db: Db, blobs: BlobStore): Ingest {
  return {
    startRun: (run) => startRun(db, run),
    diff: (runId, postings) => diff(db, runId, postings),
    diffOrFinish: (runId, postings, finish) => diffOrFinish(db, runId, postings, finish),
    syncRun: (runId, input) => syncRun(db, runId, input),
    missingBlobs: async (hashes) => {
      const absent = await Promise.all(
        hashes.map(async (h) => ((await blobs.has(jdKey(h))) ? null : h)),
      );
      return absent.filter((h): h is string => h !== null);
    },
    putJd: (hash, gz) => blobs.put(jdKey(hash), gz),
    applyJobs: (runId, jobs, uploaded) =>
      applyJobs(
        db,
        blobs,
        runId,
        jobs,
        undefined,
        uploaded === undefined ? undefined : { uploaded },
      ),
    finalize: (runId, body) => finalize(db, runId, body),
  };
}

interface Meter {
  subrequests: number;
}

/** Wrap a call so each one counts against the invocation's subrequest budget. */
function metered<A extends unknown[], R>(meter: Meter, fn: (...args: A) => R) {
  return (...args: A): R => {
    meter.subrequests++;
    return fn(...args);
  };
}

/** A queue message carries the counters only; in-memory slice results stay local. */
const progressOf = ({ refused: _refused, applied: _applied, ...progress }: Advanced): Progress =>
  progress;
const outcomeOf = (o: Outcome) =>
  o.boardNotFound
    ? "not_found"
    : o.listingComplete
      ? "complete"
      : o.issues.some((i) => i.code === "blocked")
        ? "blocked"
        : "partial";

/**
 * One queue message: start a board's run, or continue one. Work stops at the slice budget (subrequests
 * or wall time) and the rest goes back on the queue as a slice message. Closure happens only in the
 * final slice, and only from a complete listing (the engine guards that). Errors propagate so the queue
 * retries the message; a message that keeps failing lands in the dead-letter queue, and its run is
 * reaped as partial.
 */
export async function handleCollect(msg: CollectMessage, env: CollectEnv): Promise<void> {
  const started = nowMs(env);
  const meter: Meter = { subrequests: 0 };
  // Its host breaker is created per queue message only (not persisted or shared across cloud invocations).
  const base = createHostLimiter({
    hostKey: podKey,
    perHostConcurrency: (h) => policyForHost(h).concurrency,
  });
  const counted: HostLimiter = {
    run: (host, task) => {
      meter.subrequests++;
      return base.run(host, task);
    },
    setLimits: (limits) => base.setLimits(limits),
  };
  // Every R2 call is a subrequest, including the existence checks the ingest makes per description.
  const blobs: BlobStore = {
    has: metered(meter, (key: string) => env.blobs.has(key)),
    put: metered(meter, (key: string, bytes: Uint8Array) => env.blobs.put(key, bytes)),
    get: metered(meter, (key: string) => env.blobs.get(key)),
    delete: metered(meter, (key: string) => env.blobs.delete(key)),
    deleteMany: metered(meter, (keys: string[]) => env.blobs.deleteMany(keys)),
    list: metered(meter, (options: Parameters<BlobStore["list"]>[0]) => env.blobs.list(options)),
  };
  const scratch: Scratch = blobs;
  const direct = directIngest(env.db, blobs);
  const options: EngineOptions = {
    ingest: {
      startRun: metered(meter, direct.startRun),
      diff: metered(meter, direct.diff),
      diffOrFinish: metered(meter, direct.diffOrFinish),
      syncRun: metered(meter, direct.syncRun),
      missingBlobs: metered(meter, direct.missingBlobs),
      putJd: metered(meter, direct.putJd),
      applyJobs: metered(meter, direct.applyJobs),
      finalize: metered(meter, direct.finalize),
    },
    scratch,
    log: { info() {}, warn() {}, error() {} },
    now: () => nowSeconds(env),
    maxResponseBytes: WORKER_MAX_RESPONSE_BYTES,
    ...(env.fetch ? { fetch: env.fetch } : {}),
    limiter: gatedLimiter(
      counted,
      (host) => policyForHost(host).gapMs,
      batchedGate((host, gapMs, count) => {
        meter.subrequests++;
        return env.reserve(podKey(host), gapMs, count);
      }),
    ),
  };
  // The engine asks before each posting. The first ask always says go: a slice that spends its budget
  // on overhead (loading the plan, listing) must still make progress, or the run would loop forever.
  let asked = 0;
  const stop = () => {
    const before = asked++;
    if (before === 0) return false;
    return (
      before >= SLICE_POSTINGS ||
      meter.subrequests >= env.sliceSubrequests ||
      nowMs(env) - started >= env.sliceMs
    );
  };
  const line = (fields: Record<string, unknown>): void => {
    env.log({ wall_ms: nowMs(env) - started, subrequests: meter.subrequests, ...fields });
  };

  if (msg.kind === "slice") {
    const plan = await loadPlan(scratch, msg.runId);
    return resume(env, options, plan, msg.progress, stop, line, true);
  }

  const source = await sourceConfig(env.db, msg.sourceId);
  if (!source) return line({ source: msg.sourceId, outcome: "skipped", reason: "unknown source" });
  // Never collect a board that needs the Mac's egress, even if a start was queued before it was marked.
  if (needsLocalEgress(source))
    return line({ source: source.id, outcome: "skipped", reason: "local egress" });
  const fields = { source: source.id, platform: source.platform };
  let begun: Awaited<ReturnType<typeof begin>>;
  try {
    begun = await begin(options, {
      runId: msg.runId,
      source,
      runnerId: "worker",
      version: env.version,
      startedAt: nowSeconds(env),
      deadlineMs: started + env.sliceMs,
    });
  } catch (error) {
    // Another run holds the board (the Mac runner, or an earlier message). Not a failure, but the message
    // is acked, so the board is moved off "due now" and retried later (see deferBusy).
    if (error instanceof IngestError && error.status === 409) {
      await deferBusy(env.db, msg.sourceId, nowSeconds(env));
      return line({ ...fields, outcome: "busy" });
    }
    throw error;
  }
  if ("finished" in begun) {
    return line({
      ...fields,
      outcome: outcomeOf(begun.finished),
      requests: begun.finished.requests,
      listed: 0,
      changed: 0,
    });
  }
  return resume(env, options, begun.plan, begun.progress, stop, line, false);
}

async function resume(
  env: CollectEnv,
  options: EngineOptions,
  plan: Plan,
  progress: Progress,
  stop: () => boolean,
  line: (fields: Record<string, unknown>) => void,
  planStored: boolean,
): Promise<void> {
  const fields = { source: plan.source.id, platform: plan.source.platform };
  const next = await advance(options, plan, progress, stop);
  if (next.refused) {
    // A host breaker refused the detail phase: finalize partial now (never closes jobs) instead of enqueueing
    // another slice, which would get a fresh per-message breaker and ignore Retry-After.
    const outcome = await finishPartial(options, plan, next, { planStored });
    return line({
      ...fields,
      outcome: outcomeOf(outcome),
      listed: 0,
      changed: plan.changed.length,
      requests: next.requests,
      detailsComplete: false,
    });
  }
  if (next.offset < plan.changed.length) {
    // Only a run that continues needs its plan in scratch (a start message that finishes in one
    // slice never writes it). Written before the slice message is sent, so the message finds it.
    if (!planStored) await savePlan(options.scratch, plan);
    await env.queue.send({
      kind: "slice",
      sourceId: plan.source.id,
      runId: plan.runId,
      progress: progressOf(next),
    });
    return line({
      ...fields,
      outcome: "continued",
      offset: next.offset,
      of: plan.changed.length,
      requests: next.requests,
    });
  }
  const outcome = await complete(options, plan, next, { planStored });
  line({
    ...fields,
    outcome: outcomeOf(outcome),
    listed: plan.listed,
    changed: plan.changed.length,
    requests: next.requests,
    detailsComplete: next.detailsComplete,
  });
}

/** Cloudflare Queues accepts at most 100 messages per `sendBatch`. */
const SEND_BATCH_MAX = 100;

/** Queue a start message for each claimed board. The run id is chosen here, so a retry is idempotent. */
async function sendStarts(env: CollectEnv, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += SEND_BATCH_MAX) {
    await env.queue.sendBatch(
      ids
        .slice(i, i + SEND_BATCH_MAX)
        .map((sourceId) => ({ body: { kind: "start", sourceId, runId: crypto.randomUUID() } })),
    );
  }
}

/**
 * Cron tick: claim up to `batch` due boards (one statement, leased for 30 minutes) and enqueue a
 * start message for each. Does nothing unless the kill switch is on.
 */
export async function enqueueDue(env: CollectEnv, batch: number): Promise<{ enqueued: number }> {
  if (!env.enabled) return { enqueued: 0 };
  const claimed = await claimDue(env.db, nowSeconds(env), batch);
  await sendStarts(
    env,
    claimed.map((s) => s.id),
  );
  return { enqueued: claimed.length };
}

/** Admin: collect named boards now, ignoring their due time. Returns the ids that were claimed. */
export async function enqueueNamed(
  env: CollectEnv,
  ids: string[],
): Promise<{ enqueued: string[] }> {
  const claimed = (await claimSources(env.db, ids, nowSeconds(env))).map((s) => s.id);
  await sendStarts(env, claimed);
  return { enqueued: claimed };
}
