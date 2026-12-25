import { availableParallelism } from "node:os";
import type { Cpu } from "@tallo/collect";
import Piscina from "piscina";

export interface CpuPool extends Cpu {
  readonly size: number;
  close(): Promise<void>;
}

/** Threads to use unless told otherwise: leave one core for the event loop, cap at 4. */
export const defaultThreads = () => Math.max(1, Math.min(4, availableParallelism() - 1));

/**
 * A fixed pool of worker threads for the CPU-heavy steps (hash, map, prepare, gzip). Piscina queues each request to
 * a free thread and replaces a thread that dies; a failed task rejects its own request.
 */
export function createCpuPool(size: number): CpuPool {
  const pool = new Piscina({
    filename: new URL("./cpu-worker.ts", import.meta.url).href,
    minThreads: size,
    maxThreads: size,
    idleTimeout: Number.POSITIVE_INFINITY,
  });
  // Piscina would start fresh threads for work sent after close; a late request is a bug, so it fails loudly.
  let closed = false;
  const run = <T>(name: keyof Cpu, task: unknown[]): Promise<T> =>
    closed ? Promise.reject(new Error("CPU pool is closed")) : pool.run(task, { name });
  return {
    size,
    hashes: (source, listings) => run("hashes", [source, listings]),
    prepare: (source, posting, hash) => run("prepare", [source, posting, hash]),
    close: () => {
      closed = true;
      return pool.close();
    },
  };
}
