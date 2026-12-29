import { sha256, stableStringify } from "@tallo/catalog";
import type { Json, Platform, RawPosting } from "@tallo/contracts";

/**
 * Raw posting details the collector keeps, so a map or prepare change re-maps from what the source already said
 * instead of asking it again (a Workday version bump was days of detail requests). Entries are keyed by the listing
 * fingerprint without the versions: while the fingerprint is unchanged, the source signals no change, so the detail
 * still holds. The engine stays storage-free; the Mac runner stores it locally.
 */
export interface DetailCache {
  /** The detail stored for this posting under this listing key, or undefined. */
  get(sourceId: string, postingId: string, key: string): Json | undefined;
  set(sourceId: string, postingId: string, key: string, detail: Json): void;
  /** Forget the board's postings its complete listing no longer has (closed postings leave the cache). */
  retain(sourceId: string, postingIds: readonly string[]): void;
}

/** The cache key of a listing: its fingerprint alone, so a version bump keeps it. */
export const detailKey = (platform: Platform, listing: RawPosting["listing"]): Promise<string> =>
  sha256(stableStringify(platform.fingerprint?.(listing) ?? listing));
