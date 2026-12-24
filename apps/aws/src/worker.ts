import {
  type Advanced,
  advance,
  batchedGate,
  begin,
  complete,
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
import { type FinalizeResult, needsLocalEgress, type SourceConfig } from "@tallo/contracts";
import { createHostLimiter, podKey } from "@tallo/http";
import { EvidenceBuffer } from "./evidence.ts";
import { IngestHttpError } from "./ingest-http.ts";
import { RUN_TTL_SECONDS, runPk, runSk, sourcePk, sourceSk } from "./keys.ts";
import type { Logger } from "./logger.ts";
import type { ObjectStore } from "./object-store.ts";
import type { Row } from "./schema.ts";
import type { PipelineStore } from "./store.ts";

export type WorkMessage =
  | { kind: "start"; runId: string; runDate: string; source: SourceConfig; slices?: number }
  | {
      kind: "slice";
      runId: string;
      runDate: string;
      sourceId: string;
      progress: Progress;
      slices?: number;
    };

export interface WorkerConfig {
  landingPrefix: string;
  slicePostings: number;
  sliceSeconds: number;
  maxSlices: number;
  collectorVersion: string;
  runnerId: string;
}

export interface WorkerRuntime {
  store: PipelineStore;
  objects: ObjectStore;
  ingest: Ingest;
  queue: { send(message: WorkMessage): Promise<void> };
  config: WorkerConfig;
  log: Logger;
  now: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  fetch?: typeof fetch;
  retryDelay?: (attempt: number) => number;
}

export interface WorkerSummary {
  sourceId: string;
  runId: string;
  outcome: string;
  listed?: number;
  changed?: number;
  requests?: number;
  offset?: number;
  of?: number;
}

const outcomeOf = (o: Outcome): string =>
  o.boardNotFound
    ? "not_found"
    : o.listingComplete
      ? "complete"
      : o.issues.some((i) => i.code === "blocked")
        ? "blocked"
        : "partial";

function scratchOf(objects: ObjectStore): Scratch {
  return {
    put: (key, bytes) => objects.put(key, bytes),
    get: (key) => objects.get(key),
    delete: (key) => objects.delete([key]),
  };
}

async function markStart(
  store: PipelineStore,
  source: SourceConfig,
  runId: string,
  nowSec: number,
): Promise<void> {
  const pk = sourcePk(source.id);
  const existing = (await store.get(pk, sourceSk)) ?? {};
  await store.put({
    ...existing,
    pk,
    sk: sourceSk,
    sourceId: source.id,
    platform: source.platform,
    key: source.key,
    company: source.company,
    lastRunId: runId,
    activeRunId: runId,
    activePlanKey: `work/${runId}/plan.json`,
    activeOffset: 0,
    lastStatus: "running",
    updatedAt: nowSec,
  });
}

async function markSlice(
  store: PipelineStore,
  sourceId: string,
  runId: string,
  offset: number,
  nowSec: number,
): Promise<void> {
  const pk = sourcePk(sourceId);
  const existing = (await store.get(pk, sourceSk)) ?? {};
  await store.put({
    ...existing,
    pk,
    sk: sourceSk,
    activeRunId: runId,
    activeOffset: offset,
    updatedAt: nowSec,
  });
}

async function markFinished(
  store: PipelineStore,
  source: SourceConfig,
  runId: string,
  outcome: string,
  finishedAt: number,
  durationSec: number,
  requests: number,
  nowSec: number,
  issues: unknown[],
): Promise<void> {
  const pk = sourcePk(source.id);
  const existing = (await store.get(pk, sourceSk)) ?? {};
  const prevEwma = typeof existing.ewmaDurationS === "number" ? existing.ewmaDurationS : null;
  const prevReq = typeof existing.ewmaRequests === "number" ? existing.ewmaRequests : null;
  const complete = outcome === "complete";
  await store.put({
    ...existing,
    pk,
    sk: sourceSk,
    sourceId: source.id,
    platform: source.platform,
    key: source.key,
    company: source.company,
    lastRunId: runId,
    activeRunId: null,
    activePlanKey: null,
    activeOffset: 0,
    lastStatus: outcome,
    lastFinishedAt: finishedAt,
    lastCompleteAt: complete ? finishedAt : (existing.lastCompleteAt ?? null),
    failureCount: complete
      ? 0
      : (typeof existing.failureCount === "number" ? existing.failureCount : 0) + 1,
    ewmaDurationS: prevEwma === null ? durationSec : 0.7 * prevEwma + 0.3 * durationSec,
    ewmaRequests: prevReq === null ? requests : 0.7 * prevReq + 0.3 * requests,
    claimUntil: 0,
    queuedRunId: null,
    lastError: issues.length > 0 ? JSON.stringify(issues.slice(0, 3)) : null,
    updatedAt: nowSec,
  });
}

async function markBusy(store: PipelineStore, sourceId: string, nowSec: number): Promise<void> {
  const pk = sourcePk(sourceId);
  const existing = (await store.get(pk, sourceSk)) ?? {};
  await store.put({
    ...existing,
    pk,
    sk: sourceSk,
    sourceId,
    lastStatus: "busy",
    claimUntil: 0,
    updatedAt: nowSec,
  });
}

function observeIngest(
  base: Ingest,
  context: {
    source: SourceConfig;
    runId: string;
    runDate: string;
    evidence: EvidenceBuffer;
    nowSec: () => number;
    setFinalizeResult: (result: FinalizeResult) => void;
  },
): Ingest {
  const observe = (runId: string, postings: { id: string; hash: string }[]) =>
    context.evidence.addObservations(
      context.source,
      runId,
      context.runDate,
      postings,
      context.nowSec(),
    );
  return {
    startRun: (run) => base.startRun(run),
    diff: async (runId, postings) => {
      observe(runId, postings);
      return base.diff(runId, postings);
    },
    diffOrFinish: async (runId, postings, finish) => {
      observe(runId, postings);
      const result = await base.diffOrFinish(runId, postings, finish);
      if (result.finalized) context.setFinalizeResult(result.finalized);
      return result;
    },
    syncRun: async (runId, input) => {
      if (input.postings) observe(runId, input.postings);
      const result = await base.syncRun(runId, input);
      if (result.finalized) context.setFinalizeResult(result.finalized);
      return result;
    },
    missingBlobs: (hashes) => base.missingBlobs(hashes),
    putJd: (hash, gz) => base.putJd(hash, gz),
    applyJobs: (runId, jobs, uploaded) => base.applyJobs(runId, jobs, uploaded),
    finalize: async (runId, body) => {
      const result = await base.finalize(runId, body);
      context.setFinalizeResult(result);
      return result;
    },
  };
}

function buildRunRow(args: {
  source: SourceConfig;
  runId: string;
  runDate: string;
  startedAt: number;
  finishedAt: number;
  outcome: Outcome;
  label: string;
  finalizeResult: FinalizeResult | undefined;
}): Row {
  const { source, runId, runDate, startedAt, finishedAt, outcome, label, finalizeResult } = args;
  return {
    platform: source.platform,
    date: runDate,
    source_id: source.id,
    company: source.company,
    run_id: runId,
    started_at: startedAt,
    finished_at: finishedAt,
    duration_ms: Math.max(0, (finishedAt - startedAt) * 1000),
    outcome: label,
    listing_complete: outcome.listingComplete,
    details_complete: outcome.detailsComplete,
    not_modified: outcome.notModified,
    board_not_found: outcome.boardNotFound,
    requests: outcome.requests,
    listed: outcome.notModified ? 0 : outcome.seenIds.length,
    changed: outcome.changed,
    closed: finalizeResult?.closed ?? null,
    reopened: finalizeResult?.reopened ?? null,
    issues_json: JSON.stringify(outcome.issues ?? []),
  };
}

async function writeRunLedger(
  store: PipelineStore,
  row: Row,
  sourceId: string,
  slices: number,
  nowSec: number,
): Promise<void> {
  await store.put({
    pk: runPk(String(row.run_id)),
    sk: runSk,
    runId: String(row.run_id),
    sourceId,
    platform: String(row.platform),
    company: String(row.company),
    runDate: String(row.date),
    startedAt: Number(row.started_at),
    finishedAt: Number(row.finished_at),
    durationMs: Number(row.duration_ms),
    outcome: String(row.outcome),
    requests: Number(row.requests),
    listed: Number(row.listed),
    changed: Number(row.changed),
    closed: row.closed ?? null,
    reopened: row.reopened ?? null,
    slices,
    issuesJson: String(row.issues_json),
    ttl: nowSec + RUN_TTL_SECONDS,
  });
}

export async function handleMessage(
  message: WorkMessage,
  runtime: WorkerRuntime,
): Promise<WorkerSummary> {
  const nowMs = runtime.now;
  const nowSec = () => Math.floor(nowMs() / 1000);
  const evidence = new EvidenceBuffer();
  let finalizeResult: FinalizeResult | undefined;
  const { store, objects } = runtime;

  const flushEvidence = async (name: string): Promise<string[]> => {
    if (evidence.size === 0) return [];
    return evidence.flush({
      objects,
      store,
      landingPrefix: runtime.config.landingPrefix,
      nowSec: nowSec(),
      name,
    });
  };

  const makeOptions = (
    source: SourceConfig,
    runId: string,
    runDate: string,
  ): { options: import("@tallo/collect").EngineOptions; ingest: Ingest } => {
    const sleep = runtime.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    // Its host breaker is per message here only: the cloud has no persisted/shared breaker in this change.
    const baseLimiter = createHostLimiter({
      hostKey: podKey,
      perHostConcurrency: (host) => policyForHost(host).concurrency,
    });
    const gate = batchedGate(
      (host, gapMs, count) => store.reserveHostSlot(host, gapMs, count, nowMs()),
      { count: 8, now: nowMs, sleep },
    );
    const limiter = gatedLimiter(baseLimiter, (host) => policyForHost(host).gapMs, gate);
    const ingest = observeIngest(runtime.ingest, {
      source,
      runId,
      runDate,
      evidence,
      nowSec,
      setFinalizeResult: (result) => {
        finalizeResult = result;
      },
    });
    const options: import("@tallo/collect").EngineOptions = {
      ingest,
      scratch: scratchOf(objects),
      log: runtime.log,
      limiter,
      now: nowSec,
      maxResponseBytes: 16 * 1024 * 1024,
      onPrepared: (src, entry) => evidence.addPrepared(src, runId, nowSec(), entry),
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
      ...(runtime.retryDelay ? { retryDelay: runtime.retryDelay } : {}),
    };
    return { options, ingest };
  };

  const finish = async (
    source: SourceConfig,
    runId: string,
    runDate: string,
    startedAt: number,
    outcome: Outcome,
    slices: number,
  ): Promise<WorkerSummary> => {
    const label = outcomeOf(outcome);
    const finishedAt = outcome.finishedAt;
    const row = buildRunRow({
      source,
      runId,
      runDate,
      startedAt,
      finishedAt,
      outcome,
      label,
      finalizeResult,
    });
    evidence.setRunRow(row);
    await flushEvidence(`${runId}-final`);
    const now = nowSec();
    await writeRunLedger(store, row, source.id, slices, now);
    await markFinished(
      store,
      source,
      runId,
      label,
      finishedAt,
      Math.max(0, finishedAt - startedAt),
      outcome.requests,
      now,
      outcome.issues ?? [],
    );
    return {
      sourceId: source.id,
      runId,
      outcome: label,
      listed: Number(row.listed),
      changed: Number(row.changed),
      requests: outcome.requests,
    };
  };

  const resume = async (
    source: SourceConfig,
    runId: string,
    runDate: string,
    plan: Plan,
    progress: Progress,
    planStored: boolean,
    slices: number,
    built: ReturnType<typeof makeOptions>,
  ): Promise<WorkerSummary> => {
    const { options, ingest } = built;
    let asked = 0;
    const sliceStarted = nowMs();
    const stop = () => {
      const before = asked++;
      if (before === 0) return false;
      return (
        before >= runtime.config.slicePostings ||
        nowMs() - sliceStarted >= runtime.config.sliceSeconds * 1000
      );
    };
    const next: Advanced = await advance(options, plan, progress, stop);
    const nextSlices = slices + 1;
    await flushEvidence(`${runId}-${next.offset}`);
    if (next.refused) {
      // A host breaker refused the detail phase: finalize partial now (never closes jobs), not another slice.
      const outcome = await finishPartial(options, plan, next, { planStored });
      return finish(source, runId, runDate, plan.startedAt, outcome, nextSlices);
    }
    if (next.offset < plan.changed.length) {
      if (nextSlices >= runtime.config.maxSlices) {
        const outcome = await complete(
          options,
          {
            ...plan,
            changed: plan.changed.slice(0, next.offset),
            listing: { complete: false, emptyIsAuthoritative: false },
          },
          {
            ...next,
            detailsComplete: false,
            issues: [
              { code: "budget", message: "AWS slice limit reached; finish this board on the Mac" },
              ...next.issues,
            ],
          },
          { planStored },
        );
        return finish(source, runId, runDate, plan.startedAt, outcome, nextSlices);
      }
      if (!planStored) await savePlan(scratchOf(objects), plan);
      const { refused: _refused, applied: _applied, ...progress } = next;
      await runtime.queue.send({
        kind: "slice",
        runId,
        runDate,
        sourceId: source.id,
        progress,
        slices: nextSlices,
      });
      await markSlice(store, source.id, runId, next.offset, nowSec());
      return {
        sourceId: source.id,
        runId,
        outcome: "continued",
        offset: next.offset,
        of: plan.changed.length,
        requests: next.requests,
      };
    }
    void ingest;
    const outcome = await complete(options, plan, next, { planStored });
    return finish(source, runId, runDate, plan.startedAt, outcome, nextSlices);
  };

  if (message.kind === "slice") {
    const plan = await loadPlan(scratchOf(objects), message.runId);
    const built = makeOptions(plan.source, message.runId, message.runDate);
    return resume(
      plan.source,
      message.runId,
      message.runDate,
      plan,
      message.progress,
      true,
      message.slices ?? 1,
      built,
    );
  }

  const { source, runId, runDate } = message;
  if (needsLocalEgress(source)) {
    runtime.log.info(
      { source: source.id, outcome: "skipped", reason: "local egress" },
      "skipping board",
    );
    return { sourceId: source.id, runId, outcome: "skipped" };
  }
  const startedAt = nowSec();
  const startedMs = nowMs();
  await markStart(store, source, runId, startedAt);
  const built = makeOptions(source, runId, runDate);
  let begun: Awaited<ReturnType<typeof begin>>;
  try {
    begun = await begin(built.options, {
      runId,
      source,
      runnerId: runtime.config.runnerId,
      version: runtime.config.collectorVersion,
      startedAt,
      deadlineMs: startedMs + runtime.config.sliceSeconds * 1000,
    });
  } catch (error) {
    if (error instanceof IngestHttpError && error.status === 409) {
      await markBusy(store, source.id, nowSec());
      return { sourceId: source.id, runId, outcome: "busy" };
    }
    throw error;
  }
  if ("finished" in begun) {
    return finish(source, runId, runDate, startedAt, begun.finished, message.slices ?? 1);
  }
  return resume(source, runId, runDate, begun.plan, begun.progress, false, 0, built);
}

// --- Lambda entry point -------------------------------------------------------

let cachedRuntime: Promise<WorkerRuntime> | undefined;

async function productionRuntime(): Promise<WorkerRuntime> {
  if (!cachedRuntime) {
    cachedRuntime = (async () => {
      const { SQSClient, SendMessageCommand } = await import("@aws-sdk/client-sqs");
      const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
      const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
      const { SSMClient } = await import("@aws-sdk/client-ssm");
      const { loadR2Credentials, r2Client, readParameter, requireEnv } = await import(
        "./config.ts"
      );
      const { DynamoPipelineStore } = await import("./store.ts");
      const { R2ObjectStore } = await import("./object-store.ts");
      const { createHttpIngest } = await import("./ingest-http.ts");
      const { jsonLogger } = await import("./logger.ts");

      const ssm = new SSMClient({});
      const tableName = requireEnv("TABLE_NAME");
      const queueUrl = requireEnv("QUEUE_URL");
      const bucket = requireEnv("R2_BUCKET");
      const apiUrl = requireEnv("TALLO_API_URL");
      const ingestToken = await readParameter(ssm, requireEnv("INGEST_TOKEN_PARAM"));
      const r2 = await loadR2Credentials(ssm, {
        R2_ACCOUNT_ID_PARAM: requireEnv("R2_ACCOUNT_ID_PARAM"),
        R2_ACCESS_KEY_PARAM: requireEnv("R2_ACCESS_KEY_PARAM"),
        R2_SECRET_KEY_PARAM: requireEnv("R2_SECRET_KEY_PARAM"),
        R2_BUCKET: bucket,
      });
      const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        marshallOptions: { removeUndefinedValues: true },
      });
      const sqs = new SQSClient({});
      return {
        store: new DynamoPipelineStore({ client: ddb, tableName }),
        objects: new R2ObjectStore(r2Client(r2), bucket),
        ingest: createHttpIngest({ baseUrl: apiUrl, token: ingestToken }),
        queue: {
          send: async (message) => {
            await sqs.send(
              new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(message) }),
            );
          },
        },
        config: {
          landingPrefix: process.env.LANDING_PREFIX ?? "landing",
          slicePostings: Number(process.env.SLICE_POSTINGS ?? "100"),
          sliceSeconds: Number(process.env.SLICE_SECONDS ?? "480"),
          maxSlices: Number(requireEnv("MAX_SLICES")),
          collectorVersion: process.env.COLLECTOR_VERSION ?? "aws-0.1.0",
          runnerId: process.env.RUNNER_ID ?? "aws-lambda",
        },
        log: jsonLogger("collector"),
        now: Date.now,
      };
    })();
    cachedRuntime.catch(() => {
      cachedRuntime = undefined;
    });
  }
  return cachedRuntime;
}

interface SqsRecordLike {
  body: string;
}

interface SqsEventLike {
  Records: SqsRecordLike[];
}

interface LambdaContextLike {
  getRemainingTimeInMillis?: () => number;
}

export async function handler(
  event: SqsEventLike,
  context?: LambdaContextLike,
): Promise<{ batchItemFailures: { itemIdentifier: string }[] } | WorkerSummary[]> {
  const runtime = await productionRuntime();
  const summaries: WorkerSummary[] = [];
  for (const record of event.Records ?? []) {
    const message = JSON.parse(record.body) as WorkMessage;
    const summary = await handleMessage(message, runtime);
    summaries.push(summary);
    runtime.log.info(
      { ...summary, remaining_ms: context?.getRemainingTimeInMillis?.() ?? null },
      "collected",
    );
  }
  return summaries;
}
