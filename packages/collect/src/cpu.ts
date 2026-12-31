import { prepareJob, sha256, stableStringify } from "@tallo/catalog";
import type { JobFacts, Platform, RawPosting, SourceConfig } from "@tallo/contracts";
import { platformFor } from "@tallo/platforms";

/**
 * A listing's hash: its fingerprint alone. It changes only when the source does, so it is both the change signal sent
 * to the server and the detail cache key. Version bumps are carried apart (`mapVersion`), so they re-map without
 * making every stored row look changed.
 */
export const listingHash = (platform: Platform, listing: RawPosting["listing"]): Promise<string> =>
  sha256(stableStringify(platform.fingerprint?.(listing) ?? listing));

/** One posting after map and prepare: wire facts, the gzipped description and any bounded-field notes. */
export interface PreparedPosting {
  facts: JobFacts;
  jd: Uint8Array;
  /** Fields nulled or cut to fit the wire contract; the engine reports them as an issue. */
  notes: string[];
}

/**
 * The CPU-heavy steps of a run, as a hook. The in-thread default is what the Worker and the tests use;
 * the Mac runner swaps in a `worker_threads` pool so network I/O never waits on hashing, HTML to text
 * and gzip. Arguments and results are plain data (structured-cloneable), and both sides run the same
 * pure code from `@tallo/catalog` and `@tallo/platforms`.
 */
export interface Cpu {
  /** `listingHash` of each listing, in order. */
  hashes(source: SourceConfig, listings: unknown[]): Promise<string[]>;
  /** Map a posting (with its detail) and prepare it. Throws when the posting has no title. */
  prepare(source: SourceConfig, posting: RawPosting, hash: string): Promise<PreparedPosting>;
}

export const inThreadCpu: Cpu = {
  async hashes(source, listings) {
    const platform = platformFor(source);
    return Promise.all(
      listings.map((listing) => listingHash(platform, listing as RawPosting["listing"])),
    );
  },
  async prepare(source, posting, hash) {
    const mapped = platformFor(source).map(posting, source);
    if (!mapped.title) throw new Error("Posting has no title");
    const { facts, jd, notes } = await prepareJob(mapped, source, hash);
    return { facts, jd, notes };
  },
};
