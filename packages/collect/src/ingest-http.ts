import {
  type ApplyResult,
  applyResultSchema,
  type CreateRun,
  type Finalize,
  type FinalizeResult,
  JD_BATCH_MAX,
  type JobFacts,
  jdBatchResultSchema,
  type StartedRun,
} from "@tallo/contracts";
import ky, { type BeforeRetryState, HTTPError } from "ky";
import type { Ingest } from "./engine.ts";

/**
 * HTTP error from the Tallo ingest API. Keeps the status, response (for Retry-After) and parsed body
 * (`data`, e.g. `{ error }`) so the runner and the Worker can classify it like a fetch/ky error.
 */
export class IngestHttpError extends Error {
  readonly status: number;
  readonly response: Response;
  readonly data: unknown;

  constructor(status: number, message: string, response?: Response, data?: unknown) {
    super(message);
    this.name = "IngestHttpError";
    this.status = status;
    this.response = response ?? new Response(null, { status });
    this.data = data;
  }
}

export interface HttpIngestOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  /** Runner key: sent as x-tallo-runner when present. */
  runnerKey?: string;
  /** Overrides the default backoff sleep. Attempt is zero-based. */
  retryDelay?: (attempt: number) => Promise<void> | void;
  timeoutMs?: number;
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
    if (timer !== undefined) clearTimeout(timer);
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

/** Every 5xx the old AWS client retried, plus ky's 408/413/429. Retry-After is honoured on 413/429/503. */
const RETRY_STATUS_CODES = [408, 413, 429, 500, 501, 502, 503, 504, 505, 506, 507, 508, 510, 511];

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function errorText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data === undefined) return "";
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

/** The Tallo ingest protocol over HTTP, shared by the Mac runner and the AWS Worker. */
export function createHttpIngest(options: HttpIngestOptions): Ingest {
  const base = options.baseUrl.replace(/\/$/, "");
  const retryDelay = options.retryDelay;
  const client = ky.create({
    fetch: options.fetch ?? globalThis.fetch,
    prefix: base,
    headers: {
      authorization: `Bearer ${options.token}`,
      ...(options.runnerKey ? { "x-tallo-runner": options.runnerKey } : {}),
    },
    timeout: options.timeoutMs ?? 120_000,
    retry: {
      limit: 3,
      methods: ["get", "post", "put"],
      statusCodes: RETRY_STATUS_CODES,
      // ky's defaults: Retry-After applies to 413, 429 and 503 (the API's D1 overload answers 503 with it).
      afterStatusCodes: [413, 429, 503],
      retryOnTimeout: true,
      ...(retryDelay ? { delay: () => 0 } : {}),
    },
    hooks: {
      ...(retryDelay
        ? {
            beforeRetry: [
              async ({ retryCount }: BeforeRetryState) => {
                await retryDelay(retryCount - 1);
              },
            ],
          }
        : {}),
      beforeError: [
        ({ error }: { error: Error }) => {
          if (!(error instanceof HTTPError)) return error;
          const url = new URL(error.request.url);
          const path = url.pathname.replace(/^\/+/, "");
          const message = `${path}: ${error.response.status} ${errorText(error.data).slice(0, 500)}`;
          return new IngestHttpError(error.response.status, message, error.response, error.data);
        },
      ],
    },
  });

  const postJson = async <T>(path: string, payload: unknown): Promise<T> => {
    const response = await client.post(path, { json: payload });
    return response.json<T>();
  };

  return {
    startRun: (run: CreateRun): Promise<StartedRun> => postJson("v1/runs", run),

    diff: (runId: string, postings: { id: string; hash: string }[]) =>
      postJson<{ changed: string[] }>(`v1/runs/${runId}/diff`, { postings }).then((r) => r.changed),

    diffOrFinish: (
      runId: string,
      postings: { id: string; hash: string }[],
      finish: Omit<Finalize, "seenIds">,
    ) =>
      postJson<{ changed: string[]; finalized?: FinalizeResult }>(
        `v1/runs/${runId}/diff-or-finish`,
        { postings, finish },
      ),

    syncRun: (
      runId: string,
      input: { finish: Omit<Finalize, "seenIds">; postings?: { id: string; hash: string }[] },
    ) =>
      postJson<{ changed: string[]; finalized?: FinalizeResult }>(`v1/runs/${runId}/sync`, {
        finish: input.finish,
        ...(input.postings === undefined ? {} : { postings: input.postings }),
      }),

    missingBlobs: async (hashes: string[]) => {
      const missing: string[] = [];
      for (let i = 0; i < hashes.length; i += 500) {
        const result = await postJson<{ missing: string[] }>("v1/blobs/check", {
          hashes: hashes.slice(i, i + 500),
        });
        missing.push(...result.missing);
      }
      return missing;
    },

    putJd: jdBatcher(
      (blobs) =>
        client
          .post("v1/blobs/jd", {
            json: {
              blobs: blobs.map((b) => ({
                hash: b.hash,
                gz: toBase64(b.gz),
              })),
            },
          })
          .json()
          .then((body) => jdBatchResultSchema.parse(body).rejected),
      (hash, gz) =>
        client
          .put(`v1/blobs/jd/${hash}`, { body: gz as Uint8Array<ArrayBuffer> })
          .then(() => undefined),
    ),

    applyJobs: async (
      runId: string,
      jobs: JobFacts[],
      uploaded?: string[],
    ): Promise<ApplyResult> => {
      const body = await postJson<unknown>(`v1/runs/${runId}/jobs`, {
        jobs,
        ...(uploaded === undefined ? {} : { uploaded }),
      });
      return applyResultSchema.parse(body);
    },

    finalize: (runId: string, body: Finalize) =>
      postJson<FinalizeResult>(`v1/runs/${runId}/finalize`, body),
  };
}
