import { sha256, stableStringify } from "@tallo/catalog";
import type { Json, Platform, RawPosting } from "@tallo/contracts";

/**
 * Raw posting details the collector keeps, so a map or prepare change re-maps from what the source already said
 * instead of asking it again (a Workday version bump was days of detail requests). Entries are keyed by the listing
 * fingerprint without the versions: while the fingerprint is unchanged, the source signals no change, so the detail
 * still holds. Some listings carry nothing that changes when the detail does (FedEx, Walmart, Radancy and
 * SuccessFactors list only ids and urls), so a store serves an entry for `DETAIL_MAX_AGE_MS` only: a bump re-fetches
 * older details and picks up edits the source made meanwhile. The engine stays storage-free; the Mac runner stores it.
 */
export interface DetailCache {
  /** The detail stored for this posting under this listing key, or undefined. */
  get(sourceId: string, postingId: string, key: string): Promise<Json | undefined>;
  set(sourceId: string, postingId: string, key: string, detail: Json): Promise<void>;
  /** Forget the board's postings its complete listing no longer has (closed postings leave the cache). */
  retain(sourceId: string, postingIds: readonly string[]): void;
}

/** How long a cached detail stands in for a request. */
export const DETAIL_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** The cache key of a listing: its fingerprint alone, so a version bump keeps it. */
export const detailKey = (platform: Platform, listing: RawPosting["listing"]): Promise<string> =>
  sha256(stableStringify(platform.fingerprint?.(listing) ?? listing));
