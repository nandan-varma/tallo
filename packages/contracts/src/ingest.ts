import { z } from "zod";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const epoch = z.number().int().nonnegative();

/** Wire form of one job: catalog-derived facts plus blob references. No description text. */
export const jobFactsSchema = z.object({
  postingId: z.string().min(1).max(512),
  title: z.string().min(1).max(500),
  url: z.string().max(2048).nullable(),
  applyUrl: z.string().max(2048).nullable(),
  locationText: z.string().max(500).nullable(),
  city: z.string().max(120).nullable(),
  region: z.string().max(120).nullable(),
  countryCode: z.string().length(2).nullable(),
  workMode: z.enum(["remote", "hybrid", "onsite"]).nullable(),
  department: z.string().max(200).nullable(),
  team: z.string().max(200).nullable(),
  employmentType: z.string().max(100).nullable(),
  requisitionId: z.string().max(200).nullable(),
  postedAt: epoch.nullable(),
  sourceUpdatedAt: epoch.nullable(),
  expiresAt: epoch.nullable(),
  excerpt: z.string().max(400),
  jdHash: hex64,
  /** Groups listings of one posting (see catalog `dedupeKey`). Required from every current collector. */
  dedupeKey: hex64,
  jdBytes: z.number().int().nonnegative(),
  /** Hash of the source listing's fingerprint (no versions); equal means the source signals no change. */
  sourceHash: hex64,
  /** Rich typed detail (all locations, compensation components, experience, extras). */
  facts: z.record(z.string(), z.unknown()),
});
export type JobFacts = z.infer<typeof jobFactsSchema>;

export const createRunSchema = z.object({
  runId: z.string().min(8).max(64),
  source: z.object({
    id: z.string().min(1).max(200),
    platform: z.string().min(1).max(50),
    key: z.string().min(1).max(300),
    company: z.string().min(1).max(200),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
  runnerId: z.string().min(1).max(100),
  collectorVersion: z.string().min(1).max(50),
  startedAt: epoch,
});
export type CreateRun = z.infer<typeof createRunSchema>;

/** The most postings one listing may carry (the engine's `maxPostings`, and `seenIds` on finalize). */
export const MAX_LISTED = 200_000;

export const jobsBatchSchema = z.object({
  jobs: z.array(jobFactsSchema).min(1).max(200),
  /**
   * Description hashes the caller has just uploaded for this batch (empty on the first call). Unreferenced
   * hashes not in this list are reported missing without an R2 HEAD; the caller uploads and re-sends them.
   */
  uploaded: z.array(hex64).max(200),
});

/** Most descriptions in one batch upload: one request instead of one each, under the zone's per-IP request limit. */
export const JD_BATCH_MAX = 50;

/** Several gzip'd descriptions, each addressed by the sha256 of its text, in one request. */
export const jdBatchSchema = z.object({
  blobs: z
    .array(z.object({ hash: hex64, gz: z.base64() }))
    .min(1)
    .max(JD_BATCH_MAX),
});

/** What a batch upload stored, and the descriptions it refused because their address did not match their text. */
export const jdBatchResultSchema = z.object({
  stored: z.number().int().nonnegative(),
  rejected: z.array(z.object({ hash: hex64, error: z.string() })),
});

const issueSchema = z.object({
  code: z.enum(["http", "schema", "pagination", "budget", "detail", "blocked", "gone"]),
  message: z.string().max(500),
  retryable: z.boolean().optional(),
  status: z.number().int().min(100).max(599).optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  url: z.string().max(500).optional(),
  postingId: z.string().max(512).optional(),
});

export const finalizeSchema = z.object({
  /** Every posting id the collection observed (listed), changed or not. */
  seenIds: z.array(z.string().min(1).max(512)).max(MAX_LISTED),
  listingComplete: z.boolean(),
  detailsComplete: z.boolean(),
  emptyIsAuthoritative: z.boolean(),
  requests: z.number().int().nonnegative(),
  finishedAt: epoch,
  issues: z.array(issueSchema).max(50),
  /**
   * The listing failed because the board does not exist: HTTP 404 on the first request. Counts toward
   * dead. A redirect off the allowlist is not a 404 (it can be egress being refused): it is a blocked run.
   */
  boardNotFound: z.boolean().default(false),
  /**
   * The listing answered 304 to the validator stored by the last complete run: nothing was listed and
   * nothing changed. The run counts as a complete listing for freshness and scheduling, but never
   * closes, ages or reopens a job. The server accepts it only when `validator` equals the stored one.
   */
  notModified: z.boolean().default(false),
  /**
   * The listing validator to keep for the next run (versioned by the engine, opaque here). Stored only
   * when the listing was complete and every posting was applied; any other run clears the stored one.
   */
  validator: z.string().max(400).nullish(),
  /**
   * The versions this run maps with (`<platform version>.<PREPARE_VERSION>`, set by the engine). A board whose stored
   * one differs answers every listed posting as changed, so a version bump re-maps the board once, and apply writes
   * only the rows whose content changed. Stored by any run that listed postings; on a re-map, rows it did not re-map
   * (open but unlisted, or in `unappliedIds`) lose their stored hash, so they re-map when next listed.
   */
  mapVersion: z.string().min(1).max(50).nullish(),
  /** Listed postings the run tried and could not apply (a failed detail or prepare); they are retried next run. */
  unappliedIds: z.array(z.string().min(1).max(512)).max(MAX_LISTED).optional(),
  /**
   * A partial run that made progress within its wall-time budget (applied at least one posting or
   * advanced the diff). It never closes jobs, but unlike a failed run it does not increment the
   * failure count and is due again immediately.
   */
  progressed: z.boolean().optional(),
});
export type Finalize = z.infer<typeof finalizeSchema>;
/** What a caller may pass: the fields with a default can be left out. */
export type FinalizeInput = z.input<typeof finalizeSchema>;

/**
 * The one call that starts a run, after the board was listed. The server diffs `postings` and, when nothing
 * changed (or there is no listing to diff: a 304 or a failed listing), records the run already finished with
 * `finish`. A changed board opens a running run and answers its changed ids for `applyJobs` and `finalize`.
 */
export const syncRunSchema = z.object({
  run: createRunSchema,
  finish: finalizeSchema.omit({ seenIds: true }),
  postings: z
    .array(z.object({ id: z.string().min(1).max(512), hash: hex64 }))
    .max(MAX_LISTED)
    .optional(),
});
export type SyncRun = z.infer<typeof syncRunSchema>;

/** What starting a run answers: the changed ids to fetch, or the finished run when nothing changed. */
export interface SyncResult {
  changed: string[];
  finalized?: FinalizeResult;
}

/** Leases a collector renews together: one request a heartbeat for every run it holds. */
export const heartbeatSchema = z.object({
  runIds: z.array(z.string().min(8).max(64)).min(1).max(1000),
});

export interface FinalizeResult {
  status: "complete" | "partial";
  closureApplied: boolean;
  closed: number;
  reopened: number;
  /** False when the run was no longer `running` (already finished or reaped) and this finalize was a no-op. */
  applied: boolean;
  /** Present only when the finalize claimed `progressed`: whether the server accepted the claim. */
  progressed?: boolean;
}

export const CLOSE_AFTER_ABSENT_RUNS = 2;

/** A board that 404s this many runs in a row is marked dead and skipped by sync. */
export const DEAD_AFTER_NOT_FOUND_RUNS = 3;

const DAY = 86_400;

/**
 * Seconds to wait between runs of a board whose complete listings stay empty, by how long it has
 * been empty (`lastPostingsAt` is the last run that listed any postings, null if none is retained).
 * Under a week: every normal run. A week to a month: every three days. Longer, or never listed: weekly.
 * A skipped run never closes anything (closure needs complete listings); it only delays one.
 * Pure: the Mac runner and any Worker scheduler call the same function.
 */
export function emptyBackoffSeconds(
  lastPostingsAt: number | null | undefined,
  now: number,
): number {
  const empty = lastPostingsAt == null ? Number.POSITIVE_INFINITY : now - lastPostingsAt;
  if (empty < 7 * DAY) return 0;
  return empty < 30 * DAY ? 3 * DAY : 7 * DAY;
}

/** A source with no successful listing for this long is flagged, then hidden from search. */
export const STALE_FLAG_DAYS = 7;
export const STALE_HIDE_DAYS = 14;

/** Bounds on one reviewed retirement request (Worker and D1 read work per call). */
export const RETIRE_MAX_SOURCES = 10;
export const RETIRE_MAX_ROWS = 5000;

/**
 * What a retirement did (or, for a dry run, would do). `orphanJdHashes` are descriptions no catalog row
 * references any more: audit and cleanup candidates, not deletion instructions: retention owns R2.
 */
export interface RetireResult {
  sources: string[];
  jobs: number;
  orphanJdHashes: string[];
  dryRun: boolean;
}

/** Shared response from the HTTP and direct-binding ingest adapters. */
export const applyResultSchema = z.object({
  applied: z.number().int().nonnegative(),
  missingBlobs: z.array(hex64),
  invalid: z.array(z.object({ postingId: z.string(), reason: z.string() })),
  bounded: z.array(z.object({ postingId: z.string(), notes: z.array(z.string()) })),
});
export type ApplyResult = z.infer<typeof applyResultSchema>;
