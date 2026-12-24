import type { Ingest } from "@tallo/collect";
import {
  type ApplyResult,
  applyResultSchema,
  type CreateRun,
  type Finalize,
  type FinalizeResult,
  type JobFacts,
  type StartedRun,
} from "@tallo/contracts";

export class IngestHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "IngestHttpError";
    this.status = status;
  }
}

export interface HttpIngestOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  retryDelay?: (attempt: number) => Promise<void> | void;
  timeoutMs?: number;
}

const trimBase = (url: string) => url.replace(/\/$/, "");

/** The Tallo ingest protocol over HTTP, mirroring apps/runner/src/api.ts (used by the Mac runner). */
export function createHttpIngest(options: HttpIngestOptions): Ingest {
  const fetchImpl = options.fetch ?? fetch;
  const base = trimBase(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const retryDelay =
    options.retryDelay ??
    ((attempt: number) => new Promise<void>((resolve) => setTimeout(resolve, 250 * 2 ** attempt)));

  const request = async (
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: { json: unknown } | { bytes: Uint8Array },
  ): Promise<Response> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= 3; attempt++) {
      let response: Response;
      try {
        response = await fetchImpl(`${base}/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${options.token}`,
            ...(body && "json" in body ? { "content-type": "application/json" } : {}),
          },
          ...(body
            ? {
                body:
                  "json" in body
                    ? JSON.stringify(body.json)
                    : (body.bytes as unknown as RequestInit["body"]),
              }
            : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = error;
        if (attempt === 3) throw error;
        await retryDelay(attempt);
        continue;
      }
      if (response.ok) return response;
      const text = (await response.text().catch(() => "")).slice(0, 500);
      if (response.status >= 500 || response.status === 429) {
        lastError = new IngestHttpError(response.status, `${path}: ${response.status} ${text}`);
        if (attempt === 3) throw lastError;
        await retryDelay(attempt);
        continue;
      }
      throw new IngestHttpError(response.status, `${path}: ${response.status} ${text}`);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };

  const json = async <T>(method: "GET" | "POST", path: string, payload?: unknown): Promise<T> => {
    const response = await request(
      method,
      path,
      payload === undefined ? undefined : { json: payload },
    );
    return (await response.json()) as T;
  };

  return {
    startRun: (run: CreateRun): Promise<StartedRun> => json("POST", "v1/runs", run),

    diff: (runId: string, postings: { id: string; hash: string }[]) =>
      json<{ changed: string[] }>("POST", `v1/runs/${runId}/diff`, { postings }).then(
        (r) => r.changed,
      ),

    diffOrFinish: (
      runId: string,
      postings: { id: string; hash: string }[],
      finish: Omit<Finalize, "seenIds">,
    ) =>
      json<{ changed: string[]; finalized?: FinalizeResult }>(
        "POST",
        `v1/runs/${runId}/diff-or-finish`,
        { postings, finish },
      ),

    syncRun: (
      runId: string,
      input: { finish: Omit<Finalize, "seenIds">; postings?: { id: string; hash: string }[] },
    ) =>
      json<{ changed: string[]; finalized?: FinalizeResult }>("POST", `v1/runs/${runId}/sync`, {
        finish: input.finish,
        ...(input.postings === undefined ? {} : { postings: input.postings }),
      }),

    missingBlobs: async (hashes: string[]) => {
      const missing: string[] = [];
      for (let i = 0; i < hashes.length; i += 500) {
        const chunk = hashes.slice(i, i + 500);
        const result = await json<{ missing: string[] }>("POST", "v1/blobs/check", {
          hashes: chunk,
        });
        missing.push(...result.missing);
      }
      return missing;
    },

    putJd: async (hash: string, gz: Uint8Array) => {
      await request("PUT", `v1/blobs/jd/${hash}`, { bytes: gz });
    },

    applyJobs: async (
      runId: string,
      jobs: JobFacts[],
      uploaded?: string[],
    ): Promise<ApplyResult> => {
      const body = await json<unknown>("POST", `v1/runs/${runId}/jobs`, {
        jobs,
        ...(uploaded === undefined ? {} : { uploaded }),
      });
      return applyResultSchema.parse(body);
    },

    finalize: (runId: string, body: Finalize) =>
      json<FinalizeResult>("POST", `v1/runs/${runId}/finalize`, body),
  };
}
