import { randomUUID } from "node:crypto";
import {
  type Cpu,
  collectSource,
  type DetailCache,
  type EngineOptions,
  type Log,
  type Outcome,
} from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";
import type { HostLimiter } from "@tallo/http";
import type { Logger } from "pino";
import type { Api } from "./api.ts";

interface SyncOptions {
  api: Api;
  /** The validator the board stored (`SourceState.listingValidator`); null for a new board. */
  validator: string | null;
  runnerId: string;
  version: string;
  log: Logger;
  /** Parallel detail fetches within one source. */
  detailConcurrency?: number;
  /** Wall-clock span after which the run yields; defaults to the engine's `MAX_RUN_MS` (6 h). */
  maxRunMs?: number;
  /** Source requests the run may make before it stops; unset: no cap. */
  maxRequests?: number;
  /** One limiter for the whole process, so per-host limits hold across parallel sources. */
  limiter?: HostLimiter;
  maxPostings?: number;
  /** CPU hook: a worker-thread pool in the CLI, this thread when absent (tests). */
  cpu?: Cpu;
  /** Raw details from earlier runs (the local cache); absent: every changed posting is fetched. */
  detailCache?: DetailCache;
  /** Injected in tests. */
  fetch?: typeof fetch;
  retryDelay?: (attempt: number) => number;
}

/** One source, one run: list, diff, fetch details for what changed, upload, finalize. */
export async function syncSource(source: SourceConfig, options: SyncOptions): Promise<Outcome> {
  const engine: EngineOptions = {
    ingest: options.api,
    log: options.log as Log,
    ...(options.limiter ? { limiter: options.limiter } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.retryDelay ? { retryDelay: options.retryDelay } : {}),
    ...(options.cpu ? { cpu: options.cpu } : {}),
    ...(options.detailCache ? { detailCache: options.detailCache } : {}),
    ...(options.maxPostings ? { maxPostings: options.maxPostings } : {}),
    ...(options.detailConcurrency ? { detailConcurrency: options.detailConcurrency } : {}),
    ...(options.maxRunMs !== undefined ? { maxRunMs: options.maxRunMs } : {}),
    ...(options.maxRequests !== undefined ? { maxRequests: options.maxRequests } : {}),
  };
  return collectSource(
    source,
    {
      runId: randomUUID(),
      runnerId: options.runnerId,
      version: options.version,
      validator: options.validator,
    },
    engine,
  );
}
