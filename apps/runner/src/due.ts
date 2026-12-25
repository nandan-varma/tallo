import { emptyBackoffSeconds, needsLocalEgress, type SourceConfig } from "@tallo/contracts";

/** `tallo sync` staleness cutoff in hours: the default for the cloud-free path, and for `--local-egress`. */
export const CLOUD_STALE_HOURS = 20;
export const LOCAL_EGRESS_STALE_HOURS = 168;

/** Which sources a sync run should collect, and which boards are dead or empty. Pure: no I/O. */

export interface SourceState {
  id: string;
  company: string;
  status: "active" | "dead" | "retiring";
  consecutiveFailures: number;
  lastRunAt: number | null;
  lastCompleteRunAt: number | null;
  /** Status of the most recent run: only a complete run can say a board is empty. */
  lastStatus?: string | null;
  /** Last run that listed any postings (null if none in the retained runs). */
  lastPostingsAt?: number | null;
  /** Server-computed epoch second the board is due again after a failed or partial run. */
  nextDueAt?: number | null;
  /** The listing validator the last complete run stored: the next listing may answer 304 to it. */
  listingValidator: string | null;
}

/** The per-board state the due checks read. */
export type DueState = Pick<
  SourceState,
  "status" | "lastCompleteRunAt" | "lastStatus" | "lastPostingsAt" | "nextDueAt"
>;

/** One predicate for the runner paths that skip a board the same way as dead: retiring too. */
export const isDeadOrRetiring = (row: Pick<SourceState, "status"> | undefined): boolean =>
  row?.status === "dead" || row?.status === "retiring";

/** One slice of the due boards, for running the same sync on several machines: `index` of `count` (0-based). */
export interface Shard {
  index: number;
  count: number;
}

/** `i/n` as a shard (`--shard 3/16` is the fourth of sixteen), or an Error message. */
export function parseShard(text: string): Shard | string {
  const match = /^(\d+)\/(\d+)$/.exec(text);
  if (!match) return `--shard must look like 0/16, got ${text}`;
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (count < 1 || index >= count) return `--shard index must be below the count: ${text}`;
  return { index, count };
}

/** FNV-1a over the source id: stable across machines and runs, so every board lands in exactly one shard. */
export function shardOf(id: string, count: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return hash % count;
}

interface DueOptions {
  platform?: string;
  /** Platforms to skip (`--exclude-platform`). Nothing is excluded by default. */
  excludePlatforms?: readonly string[];
  source?: string;
  includeDead?: boolean;
  /** Only this slice of the boards (`--shard`). */
  shard?: Shard;
  /** Skip sources whose last complete run is at or after this epoch second. */
  cutoff: number;
  limit?: number;
  /** Epoch seconds, for the empty-board back-off. Defaults to now. */
  now?: number;
}

/**
 * Whether a board is due at `now` given the staleness cutoff: its last complete run is older than the
 * cutoff, it is not waiting out the empty-board back-off, and its last failed or partial run is not
 * still inside the server's retry back-off (`nextDueAt`).
 */
export function isDue(row: DueState | undefined, cutoff: number, now: number): boolean {
  const last = row?.lastCompleteRunAt ?? 0;
  if (!(last < cutoff)) return false;
  if (row?.lastStatus === "complete") {
    if (now - last < emptyBackoffSeconds(row.lastPostingsAt, now)) return false;
  } else if (row?.lastStatus != null && (row.nextDueAt ?? 0) > now) {
    return false;
  }
  return true;
}

/**
 * Sources to sync, oldest complete run first. Dead boards are skipped unless `includeDead`.
 * Boards whose last run was complete but empty, for a while, wait out `emptyBackoffSeconds`.
 * Boards whose last run failed or was partial wait out the server's `nextDueAt` back-off.
 * An explicit `source` bypasses the staleness cutoff and both back-offs, but not the dead check.
 */
export function dueSources<T extends { id: string; platform: string }>(
  configured: T[],
  state: Map<string, DueState>,
  options: DueOptions,
): T[] {
  const now = options.now ?? Date.now() / 1000;
  const last = (id: string) => state.get(id)?.lastCompleteRunAt ?? 0;
  const due = configured
    .filter((s) => !options.platform || s.platform === options.platform)
    .filter((s) => !options.excludePlatforms?.includes(s.platform))
    .filter((s) => !options.source || s.id === options.source)
    .filter((s) => !options.shard || shardOf(s.id, options.shard.count) === options.shard.index)
    .filter((s) => state.get(s.id)?.status !== "retiring")
    .filter((s) => options.includeDead || !isDeadOrRetiring(state.get(s.id)))
    .filter((s) => options.source || isDue(state.get(s.id), options.cutoff, now))
    .sort((a, b) => last(a.id) - last(b.id));
  return options.limit ? due.slice(0, options.limit) : due;
}

/**
 * The boards only the Mac can reach (`params.egress: "local"`), for `tallo sync --local-egress`.
 * Feed the result to `dueSources` like any other list, so the cutoff and back-off still apply.
 */
export function localEgressSources<T extends Pick<SourceConfig, "params">>(configured: T[]): T[] {
  return configured.filter((s) => needsLocalEgress(s));
}

/** Sources the server has marked dead, by id. Remove them from `sources/` once reviewed. */
export function deadSources(rows: SourceState[]): SourceState[] {
  return rows.filter((r) => r.status === "dead").sort((a, b) => a.id.localeCompare(b.id));
}

/** One line per dead board, for `tallo sources --dead`. */
export function formatDead(rows: SourceState[]): string {
  if (rows.length === 0) return "No dead boards.";
  const lines = rows.map((r) => {
    const last = r.lastRunAt ? new Date(r.lastRunAt * 1000).toISOString().slice(0, 10) : "never";
    return `${r.id}\t${r.company}\t404 x${r.consecutiveFailures}\tlast run ${last}`;
  });
  return `${rows.length} dead (remove from sources/ to stop tracking):\n${lines.join("\n")}`;
}
