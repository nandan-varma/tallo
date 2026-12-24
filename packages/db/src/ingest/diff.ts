import type { FinalizeInput, FinalizeResult } from "@tallo/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.ts";
import { batch, CHUNK, chunks, jsonIds, nowSeconds } from "../db.ts";
import { IngestError } from "../ingest-error.ts";
import { jobs, runs } from "../schema.ts";
import { finalize, finishCore, finishedResult, readRunForFinish } from "./finish.ts";

/**
 * Which listed postings are new or changed. Pure read: nothing is written. The hash lookup is scoped to the
 * listed ids (through the unique (source_id, posting_id) index), so closed rows a board still carries are not
 * read on every run, and the run lookup shares the same statement batch (one round trip for a typical board).
 */
export async function diff(
  db: Db,
  runId: string,
  postings: { id: string; hash: string }[],
): Promise<string[]> {
  const parts = postings.length > 0 ? chunks(postings, CHUNK) : [[]];
  const results = (await batch(
    db,
    parts.map((part) =>
      db
        .select({ postingId: jobs.postingId, hash: jobs.sourceHash })
        .from(runs)
        .leftJoin(
          jobs,
          and(
            eq(jobs.sourceId, runs.sourceId),
            sql`${jobs.postingId} IN ${jsonIds(part.map((p) => p.id))}`,
          ),
        )
        .where(eq(runs.id, runId)),
    ),
  )) as ({ postingId: string | null; hash: string | null }[] | undefined)[];
  if (!results[0]?.length) throw new IngestError(404, `Unknown run ${runId}`);
  const known = new Map<string, string>();
  for (const rows of results)
    for (const row of rows ?? [])
      if (row.postingId !== null && row.hash !== null) known.set(row.postingId, row.hash);
  return postings.filter((p) => known.get(p.id) !== p.hash).map((p) => p.id);
}

/**
 * `diff` and, when no posting changed, `finalize` in the same call (one round trip for an unchanged
 * board). The finalize is the ordinary one, idempotent on runId; a changed board only gets its diff.
 */
export async function diffOrFinish(
  db: Db,
  runId: string,
  postings: { id: string; hash: string }[],
  finish: Omit<FinalizeInput, "seenIds">,
  now = nowSeconds(),
): Promise<{ changed: string[]; finalized?: FinalizeResult }> {
  const changed = await diff(db, runId, postings);
  if (changed.length > 0) return { changed };
  const finalized = await finalize(
    db,
    runId,
    { ...finish, seenIds: postings.map((p) => p.id) },
    now,
  );
  return { changed, finalized };
}

/** Diff against a source's stored rows for the second-call sync path. */
async function diffForSource(
  db: Db,
  sourceId: string,
  postings: { id: string; hash: string }[],
): Promise<string[]> {
  if (postings.length === 0) return [];
  const parts = chunks(postings, CHUNK);
  const results = (await batch(
    db,
    parts.map((part) =>
      db
        .select({ postingId: jobs.postingId, hash: jobs.sourceHash })
        .from(jobs)
        .where(
          and(
            eq(jobs.sourceId, sourceId),
            sql`${jobs.postingId} IN ${jsonIds(part.map((p) => p.id))}`,
          ),
        ),
    ),
  )) as ({ postingId: string; hash: string }[] | undefined)[];
  const known = new Map<string, string>();
  for (const rows of results) for (const row of rows ?? []) known.set(row.postingId, row.hash);
  return postings.filter((p) => known.get(p.id) !== p.hash).map((p) => p.id);
}

export interface SyncRunInput {
  finish: Omit<FinalizeInput, "seenIds">;
  /** The listed postings for a full listing; absent for a 304 or a failed listing. */
  postings?: { id: string; hash: string }[];
}

/**
 * Second call for a started run: diff the listing and, when nothing changed (or when there is no
 * listing to diff: a 304 or a failed listing), finalize as well. The running run row was created by
 * `startRun` before listing, so the busy/lease/reaper lock and the finalize `stillRunning` guard stay
 * intact. A changed board answers its changed ids for `applyJobs` and a later `finalize`.
 */
export async function syncRun(
  db: Db,
  runId: string,
  input: SyncRunInput,
  now = nowSeconds(),
): Promise<{ changed: string[]; finalized?: FinalizeResult }> {
  const state = await readRunForFinish(db, runId);
  if (state.status !== "running") {
    return { changed: [], finalized: finishedResult(state.status, state) };
  }
  const changed = input.postings ? await diffForSource(db, state.sourceId, input.postings) : [];
  if (changed.length > 0) return { changed };
  const seenIds = input.postings ? input.postings.map((p) => p.id) : [];
  const finalized = await finishCore(db, {
    runId,
    sourceId: state.sourceId,
    added: state.added,
    changed: state.changed,
    before: state.before,
    claimed: input.finish,
    seenIds,
    now,
  });
  return { changed: [], finalized };
}
