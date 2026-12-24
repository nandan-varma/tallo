import { createHttpIngest, type Ingest } from "@tallo/collect";
import type { RetireResult, SourceConfig } from "@tallo/contracts";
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
 * Typed client for the Tallo API: the shared ingest protocol plus the runner's admin and maintenance calls.
 * Retries are handled by ky; requests are paced by `pacedFetch`, under the zone's per-IP limit unless
 * `runnerKey` (env TALLO_RUNNER_KEY) is given.
 */
export function createApi(
  baseUrl: string,
  token: string,
  fetchImpl?: typeof fetch,
  runnerKey = process.env.TALLO_RUNNER_KEY,
) {
  const paced = pacedFetch(
    fetchImpl ?? globalThis.fetch,
    runnerKey ? KEYED_REQUESTS_PER_SECOND : API_REQUESTS_PER_SECOND,
  );
  const ingest = createHttpIngest({ baseUrl, token, fetch: paced, runnerKey });
  const client = ky.create({
    fetch: paced,
    prefix: baseUrl.replace(/\/$/, ""),
    headers: {
      authorization: `Bearer ${token}`,
      ...(runnerKey ? { "x-tallo-runner": runnerKey } : {}),
    },
    timeout: 120_000,
    retry: { limit: 3, methods: ["get", "post", "put"] },
  });
  const api: Ingest & {
    dedupeRebuild: (
      full: boolean,
      after?: string,
    ) => Promise<{
      keys: number;
      changed: number;
      next: string | null;
    }>;
    sources: () => Promise<SourceState[]>;
    registerSources: (
      sources: SourceConfig[],
      hot: string[],
    ) => Promise<{ registered: number; skippedRetiring?: string[] }>;
    reviveSources: (sources: string[]) => Promise<{ revived: string[] }>;
    abandonRuns: (sources: string[]) => Promise<{ abandoned: number }>;
    retireSources: (
      sources: string[],
      dryRun: boolean,
    ) => Promise<RetireResult & { done?: boolean; remaining?: number }>;
    maintenanceStatus: () => Promise<MaintenanceStatus>;
    maintenancePurge: (body: { dryRun: boolean; limit?: number }) => Promise<MaintenancePage>;
    maintenanceBlobGc: (body: { dryRun: boolean; limit?: number }) => Promise<MaintenancePage>;
    maintenanceJdOrphans: (body: {
      dryRun: boolean;
      limit?: number;
      cursor?: string | null;
    }) => Promise<MaintenancePage>;
    maintenanceScratch: (body: {
      dryRun: boolean;
      limit?: number;
      cursor?: string | null;
    }) => Promise<MaintenancePage>;
  } = {
    ...ingest,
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
    maintenanceScratch: (body: { dryRun: boolean; limit?: number; cursor?: string | null }) =>
      client.post("v1/admin/maintenance/scratch", { json: body }).json<MaintenancePage>(),
  };
  return api;
}
export type Api = ReturnType<typeof createApi>;
