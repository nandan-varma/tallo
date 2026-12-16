import type { SourceConfig } from "@tallo/contracts";
import { dayPk, daySk, RUN_TTL_SECONDS, runIdFor, sourcePk, sourceSk, utcDate } from "./keys.ts";
import type { Logger } from "./logger.ts";
import type { PipelineStore } from "./store.ts";

// These ATSes include the posting details in the listing. Keep per-posting crawls on the Mac.
const samplePlatforms = new Set(["ashby", "greenhouse", "lever"]);

export interface SourceRow {
  id: string;
  platform: string;
  key: string;
  company: string;
  params?: Record<string, string | number | boolean>;
  status?: string;
  nextDueAt?: number;
  lastCompleteRunAt?: number | null;
  lastListedAt?: number | null;
  tier?: string;
}

export interface DispatchClaim {
  id: string;
  sourceId: string;
  runId: string;
  body: string;
}

export interface DispatcherRuntime {
  store: PipelineStore;
  fetchSources: () => Promise<SourceRow[]>;
  /** Send up to 10 messages; returns the ids that failed (empty when all succeeded). */
  sendBatch: (batch: DispatchClaim[]) => Promise<string[]>;
  log: Logger;
  now: () => number;
  maxBoards: number;
  budgetSeconds: number;
}

export interface DispatchSummary {
  runDate: string;
  due: number;
  selected: number;
  enqueued: number;
  skipped: number;
  budgetUsedSeconds: number;
  budgetExhausted: boolean;
  capReached: boolean;
}

export async function runDispatch(runtime: DispatcherRuntime): Promise<DispatchSummary> {
  const nowMs = runtime.now();
  const nowSec = Math.floor(nowMs / 1000);
  const runDate = utcDate(nowSec);
  const sources = await runtime.fetchSources();
  const eligible = sources
    .filter(
      (source) =>
        source.status === "active" &&
        samplePlatforms.has(source.platform) &&
        source.params?.egress !== "local" &&
        (source.nextDueAt ?? 0) <= nowSec,
    )
    .sort(
      (a, b) =>
        (a.nextDueAt ?? 0) - (b.nextDueAt ?? 0) ||
        String(a.lastCompleteRunAt ?? 0).localeCompare(String(b.lastCompleteRunAt ?? 0)) ||
        a.id.localeCompare(b.id),
    );

  let selected = 0;
  let skipped = 0;
  let budgetUsed = 0;
  let budgetExhausted = false;
  let capReached = false;
  const claimed: DispatchClaim[] = [];

  for (const source of eligible) {
    if (selected >= runtime.maxBoards) {
      capReached = true;
      break;
    }
    const state = await runtime.store.get(sourcePk(source.id), sourceSk);
    if (typeof state?.claimUntil === "number" && state.claimUntil > nowSec) {
      skipped++;
      continue;
    }
    const ewma =
      typeof state?.ewmaDurationS === "number" && state.ewmaDurationS > 0
        ? state.ewmaDurationS
        : 15;
    const estimate = Math.min(3600, Math.max(15, ewma * 1.25));
    if (selected > 0 && budgetUsed + estimate > runtime.budgetSeconds) {
      budgetExhausted = true;
      break;
    }
    const runId = runIdFor(source.id, runDate);
    const ok = await runtime.store.claimSource(source.id, runId, nowSec, nowSec + 2 * 3600);
    if (!ok) {
      skipped++;
      continue;
    }
    const config: SourceConfig = {
      id: source.id,
      platform: source.platform,
      key: source.key,
      company: source.company,
      params: source.params ? { ...source.params } : {},
    };
    claimed.push({
      id: String(claimed.length),
      sourceId: source.id,
      runId,
      body: JSON.stringify({
        kind: "start",
        runId,
        runDate,
        source: config,
        slices: 0,
      } satisfies import("./worker.ts").WorkMessage),
    });
    selected++;
    budgetUsed += estimate;
  }

  const sent = new Set<string>();
  let failedCount = 0;
  try {
    for (let i = 0; i < claimed.length; i += 10) {
      const batch = claimed.slice(i, i + 10);
      const failed = new Set(await runtime.sendBatch(batch));
      failedCount += failed.size;
      for (const entry of batch) {
        if (failed.has(entry.id)) {
          await runtime.store.releaseSourceClaim(entry.sourceId, entry.runId);
        } else {
          sent.add(entry.id);
        }
      }
    }
  } catch (error) {
    for (const entry of claimed) {
      if (!sent.has(entry.id)) {
        try {
          await runtime.store.releaseSourceClaim(entry.sourceId, entry.runId);
        } catch (releaseError) {
          runtime.log.warn(
            { source: entry.sourceId, error: String(releaseError) },
            "failed to release dispatch claim",
          );
        }
      }
    }
    throw error;
  }
  if (failedCount > 0) {
    for (const entry of claimed) {
      if (!sent.has(entry.id)) {
        await runtime.store.releaseSourceClaim(entry.sourceId, entry.runId);
      }
    }
    runtime.log.error({ failed: failedCount, runDate }, "dispatch send batch failures");
    throw new Error(`SendMessageBatch failed for ${failedCount} messages`);
  }

  const summary: DispatchSummary = {
    runDate,
    due: eligible.length,
    selected,
    enqueued: sent.size,
    skipped,
    budgetUsedSeconds: Math.round(budgetUsed),
    budgetExhausted,
    capReached,
  };
  await runtime.store.put({
    pk: dayPk(runDate),
    sk: daySk,
    date: runDate,
    due: summary.due,
    selected: summary.selected,
    enqueued: summary.enqueued,
    skipped: summary.skipped,
    budgetUsedSeconds: summary.budgetUsedSeconds,
    budgetExhausted: summary.budgetExhausted,
    capReached: summary.capReached,
    createdAt: nowSec,
    ttl: nowSec + RUN_TTL_SECONDS,
  });
  runtime.log.info(summary, "dispatch complete");
  return summary;
}

// --- Lambda entry point -------------------------------------------------------

let cachedRuntime: Promise<DispatcherRuntime> | undefined;

async function productionRuntime(): Promise<DispatcherRuntime> {
  if (!cachedRuntime) {
    cachedRuntime = (async () => {
      const { SQSClient, SendMessageBatchCommand } = await import("@aws-sdk/client-sqs");
      const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
      const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
      const { SSMClient } = await import("@aws-sdk/client-ssm");
      const { readParameter, requireEnv } = await import("./config.ts");
      const { DynamoPipelineStore } = await import("./store.ts");
      const { jsonLogger } = await import("./logger.ts");

      const ssm = new SSMClient({});
      const apiUrl = requireEnv("TALLO_API_URL").replace(/\/$/, "");
      const tableName = requireEnv("TABLE_NAME");
      const queueUrl = requireEnv("QUEUE_URL");
      const token = await readParameter(ssm, requireEnv("INGEST_TOKEN_PARAM"));
      const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        marshallOptions: { removeUndefinedValues: true },
      });
      const sqs = new SQSClient({});
      return {
        store: new DynamoPipelineStore({ client: ddb, tableName }),
        fetchSources: async () => {
          const response = await fetch(`${apiUrl}/v1/sources`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(60_000),
          });
          if (!response.ok) {
            const text = (await response.text().catch(() => "")).slice(0, 300);
            throw new Error(`GET /v1/sources failed: ${response.status} ${text}`);
          }
          const rows = (await response.json()) as SourceRow[];
          if (!Array.isArray(rows)) throw new Error("GET /v1/sources did not return an array");
          return rows;
        },
        sendBatch: async (batch) => {
          const result = await sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: queueUrl,
              Entries: batch.map((entry) => ({ Id: entry.id, MessageBody: entry.body })),
            }),
          );
          return (result.Failed ?? []).map((failure) => String(failure.Id));
        },
        log: jsonLogger("dispatcher"),
        now: Date.now,
        maxBoards: Number(requireEnv("MAX_BOARDS_PER_RUN")),
        budgetSeconds: Number(requireEnv("DAILY_WORKER_SECONDS_BUDGET")),
      };
    })();
    cachedRuntime.catch(() => {
      cachedRuntime = undefined;
    });
  }
  return cachedRuntime;
}

export async function handler(event: unknown = {}): Promise<DispatchSummary> {
  void event;
  return runDispatch(await productionRuntime());
}
