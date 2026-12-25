import { type Cpu, inThreadCpu } from "@tallo/collect";

/** The pool threads' tasks (see `pool.ts`): the same pure code as the in-thread default. */
export const hashes = (args: Parameters<Cpu["hashes"]>) => inThreadCpu.hashes(...args);
export const prepare = (args: Parameters<Cpu["prepare"]>) => inThreadCpu.prepare(...args);
