import type {
  CreateRun,
  Finalize,
  FinalizeResult,
  JobFacts,
  RetireResult,
  SourceConfig,
  StartedRun,
} from "@tallo/contracts";
import { applyResultSchema, JD_BATCH_MAX, jdBatchResultSchema } from "@tallo/contracts";
import ky from "ky";
import PQueue from "p-queue";
import type { SourceState } from "./due.ts";

/**
 * Requests a second the runner sends to the Tallo API. The zone's cost backstop blocks an IP for 10 s after 120
 * requests in 10 s; ten a second, counted in one-second windows, is at most 110 in any 10 s, so a sweep never trips
 * it and stalls every lane on a 429 from its own API.
 */
export const API_REQUESTS_PER_SECOND = 10;

/**
 * With the runner key (`TALLO_RUNNER_KEY`), a zone skip rule exempts the runner's requests from that per-IP limit:
 * only the owner feeds the API. The D1 guard in the sweep controller (503s and latency halve the boards in flight)
 * then sets the pace; this cap only stops a runaway loop.
 */
const KEYED_REQUESTS_PER_SECOND = 100;

/** `base`, with every request (ky's retries included) paced to `perSecond`. */
export function pacedFetch(base: typeof fetch, perSecond = API_REQUESTS_PER_SECOND): typeof fetch {
  const queue = new PQueue({ intervalCap: perSecond, interval: 1000 });
  return (input, init) => queue.add(() => base(input, init));
}

/** A description at least this large is uploaded on its own; batches stay well under the API's body cap. */
const JD_BATCH_BYTES = 1024 * 1024;
const JD_BATCH_WINDOW_MS = 25;

/**
 * `putJd` that gathers descriptions from every board in flight into one upload of up to JD_BATCH_MAX. Under the
 * per-IP request limit, one request a description made uploads the whole sweep's bottleneck. A batch is sent when
 * it is full, or JD_BATCH_WINDOW_MS after its first description, so boards share requests and a lone description is
 * barely held back. Each caller's promise settles with its batch: rejected when the batch failed, or when the API
 * refused that caller's description (`sendBatch` answers the refused hashes and why).
 */
export function jdBatcher(
  sendBatch: (
    blobs: { hash: string; gz: Uint8Array }[],
  ) => Promise<{ hash: string; error: string }[]>,
  sendOne: (hash: string, gz: Uint8Array) => Promise<void>,
): (hash: string, gz: Uint8Array) => Promise<void> {
  type Item = {
    hash: string;
    gz: Uint8Array;
    resolve: () => void;
    reject: (error: unknown) => void;
  };
  let pending: Item[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const batch = pending;
    pending = [];
    bytes = 0;
    if (!batch.length) return;
    sendBatch(batch.map(({ hash, gz }) => ({ hash, gz }))).then(
      (rejected) => {
        const refused = new Map(rejected.map((r) => [r.hash, r.error]));
        for (const item of batch) {
          const error = refused.get(item.hash);
          if (error === undefined) item.resolve();
          else item.reject(new Error(`Description ${item.hash} refused by the API: ${error}`));
        }
      },
      (error) => {
        for (const item of batch) item.reject(error);
      },
    );
  };
  return (hash, gz) => {
    if (gz.byteLength >= JD_BATCH_BYTES) return sendOne(hash, gz);
    return new Promise<void>((resolve, reject) => {
      if (bytes + gz.byteLength > JD_BATCH_BYTES) flush();
      pending.push({ hash, gz, resolve, reject });
      bytes += gz.byteLength;
      if (pending.length >= JD_BATCH_MAX) flush();
      else timer ??= setTimeout(flush, JD_BATCH_WINDOW_MS);
    });
  };
}

export interface MaintenancePage {
  dryRun: boolean;
  counts: Record<string, number>;
  bytes: number;
  sampleKeys: string[];
  nextCursor: string | null;
}

export interface MaintenanceStatus {
  now: number;
  blobGc: { backlog: number; ready: number; delaySeconds: number };
  closedOver30d: number;
  scratch: { cursor: string | null; seen: number; deleted: number };
  regroup: { checkedAt: number | null; ageSeconds: number | null; cursor: string | null };
  housekeeping: {
    startedAt: number;
    finishedAt: number;
    ms: number;
    steps: {
      step: string;
      ok: boolean;
      error: string | null;
      counts: Record<string, number>;
      startedAt: number;
      ms: number;
    }[];
  } | null;
}

/**
 * Typed client for the Tallo ingest API. Retries are handled by ky; requests are paced by `pacedFetch`, under the
 * zone's per-IP limit unless `runnerKey` (env TALLO_RUNNER_KEY) is given.
 */
export function createApi(
  baseUrl: string,
  token: string,
  fetchImpl?: typeof fetch,
  runnerKey = process.env.TALLO_RUNNER_KEY,
) {
  const client = ky.create({
    fetch: pacedFetch(
      fetchImpl ?? globalThis.fetch,
      runnerKey ? KEYED_REQUESTS_PER_SECOND : API_REQUESTS_PER_SECOND,
    ),
    prefix: baseUrl.replace(/\/$/, ""),
    headers: {
      authorization: `Bearer ${token}`,
      ...(runnerKey ? { "x-tallo-runner": runnerKey } : {}),
    },
    timeout: 120_000,
    retry: { limit: 3, methods: ["get", "post", "put"] },
  });
  return {
    startRun: (run: CreateRun) => client.post("v1/runs", { json: run }).json<StartedRun>(),
    diff: (runId: string, postings: { id: string; hash: string }[]) =>
      client
        .post(`v1/runs/${runId}/diff`, { json: { postings } })
        .json<{ changed: string[] }>()
        .then((r) => r.changed),
    /** Diff; when nothing changed the server also finalizes with `finish` and says so. */
    diffOrFinish: (
      runId: string,
      postings: { id: string; hash: string }[],
      finish: Omit<Finalize, "seenIds">,
    ) =>
      client
        .post(`v1/runs/${runId}/diff-or-finish`, { json: { postings, finish } })
        .json<{ changed: string[]; finalized?: FinalizeResult }>(),
    /**
     * Diff a started run and, when nothing changed (or when `postings` is absent: a 304 or a failed
     * listing), finalize it in the same call. A changed board answers its changed ids.
     */
    syncRun: (
      runId: string,
      input: { finish: Omit<Finalize, "seenIds">; postings?: { id: string; hash: string }[] },
    ) =>
      client
        .post(`v1/runs/${runId}/sync`, {
          json: {
            finish: input.finish,
            ...(input.postings === undefined ? {} : { postings: input.postings }),
          },
        })
        .json<{ changed: string[]; finalized?: FinalizeResult }>(),
    /** The server caps a check at 1000 hashes, so ask in chunks. */
    missingBlobs: async (hashes: string[]) => {
      const missing: string[] = [];
      for (let i = 0; i < hashes.length; i += 500) {
        const result = await client
          .post("v1/blobs/check", { json: { hashes: hashes.slice(i, i + 500) } })
          .json<{ missing: string[] }>();
        missing.push(...result.missing);
      }
      return missing;
    },
    /** Gathered into batch uploads (see `jdBatcher`); a large one goes alone. */
    putJd: jdBatcher(
      (blobs) =>
        client
          .post("v1/blobs/jd", {
            json: {
              blobs: blobs.map((b) => ({ hash: b.hash, gz: Buffer.from(b.gz).toString("base64") })),
            },
          })
          .json()
          .then((body) => jdBatchResultSchema.parse(body).rejected),
      (hash, gz) =>
        client
          .put(`v1/blobs/jd/${hash}`, { body: gz as Uint8Array<ArrayBuffer> })
          .then(() => undefined),
    ),
    applyJobs: (runId: string, jobs: JobFacts[], uploaded?: string[]) =>
      client
        .post(`v1/runs/${runId}/jobs`, {
          json: { jobs, ...(uploaded === undefined ? {} : { uploaded }) },
        })
        .json()
        .then((body) => applyResultSchema.parse(body)),
    finalize: (runId: string, body: Finalize) =>
      client.post(`v1/runs/${runId}/finalize`, { json: body }).json<FinalizeResult>(),
    dedupeRebuild: (full: boolean, after?: string) =>
      client
        .post("v1/admin/dedupe", { searchParams: { full, ...(after ? { after } : {}) } })
        .json<{ keys: number; changed: number; next: string | null }>(),
    sources: () => client.get("v1/sources").json<SourceState[]>(),
    /** Register reviewed board configs and the hot list (the Worker stores them in D1). */
    registerSources: (sources: SourceConfig[], hot: string[]) =>
      client
        .post("v1/admin/sources", { json: { sources, hot } })
        .json<{ registered: number; skippedRetiring?: string[] }>(),
    /** Clear dead status and the 404 streak of these boards, and make them due now. */
    reviveSources: (sources: string[]) =>
      client.post("v1/admin/sources/revive", { json: { sources } }).json<{ revived: string[] }>(),
    /** Retire reviewed boards; `dryRun` is explicit so a preview can never delete. */
    abandonRuns: (sources: string[]) =>
      client.post("v1/admin/runs/abandon", { json: { sources } }).json<{ abandoned: number }>(),
    retireSources: (sources: string[], dryRun: boolean) =>
      client
        .post("v1/admin/sources/retire", { json: { sources, dryRun } })
        .json<RetireResult & { done?: boolean; remaining?: number }>(),
    maintenanceStatus: () => client.get("v1/admin/maintenance/status").json<MaintenanceStatus>(),
    maintenancePurge: (body: { dryRun: boolean; limit?: number }) =>
      client.post("v1/admin/maintenance/purge", { json: body }).json<MaintenancePage>(),
    maintenanceBlobGc: (body: { dryRun: boolean; limit?: number }) =>
      client.post("v1/admin/maintenance/blob-gc", { json: body }).json<MaintenancePage>(),
    maintenanceJdOrphans: (body: { dryRun: boolean; limit?: number; cursor?: string | null }) =>
      client.post("v1/admin/maintenance/jd-orphans", { json: body }).json<MaintenancePage>(),
    maintenanceRawPacks: (body: { dryRun: boolean; limit?: number; cursor?: string | null }) =>
      client.post("v1/admin/maintenance/raw-packs", { json: body }).json<MaintenancePage>(),
    maintenanceScratch: (body: { dryRun: boolean; limit?: number; cursor?: string | null }) =>
      client.post("v1/admin/maintenance/scratch", { json: body }).json<MaintenancePage>(),
  };
}
export type Api = ReturnType<typeof createApi>;
