import type { JobFacts, MappedJob, SourceConfig } from "@tallo/contracts";
import { boundFacts } from "./bound.ts";
import { dedupeKey } from "./dedupe.ts";
import { gzip, sha256, stableStringify } from "./hash.ts";
import { cleanTitle, excerpt } from "./text.ts";

/**
 * Version of the prepare rules (titles, derived columns). The runner mixes it into each posting's
 * source hash, so bumping it makes the next sync re-prepare every posting, not just changed ones.
 */
export const PREPARE_VERSION = 3;

interface PreparedJob {
  facts: JobFacts;
  /** Gzipped description text, addressed by `facts.jdHash`. */
  jd: Uint8Array;
  /** Fields that did not fit the wire contract and were nulled or cut (see `boundFacts`). */
  notes: string[];
}

const MAX_EXTRAS_BYTES = 4096;

/** A shortened place name would be a different fact; keep the full value in facts.locations. */
const placeName = (value: string | undefined): string | null =>
  value !== undefined && value.length <= 120 ? value : null;

/**
 * Strict ISO 8601 calendar date or instant: `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SS[.fraction](Z|+HH:MM|+HHMM)`.
 * Returns epoch milliseconds, or undefined when the value is not one of those explicit formats or is not a real
 * calendar date/time. No lenient parsing (no month names, no missing parts, no range rollover).
 */
export function isoToMs(value: string): number | undefined {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2}))?$/.exec(
      value,
    );
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return undefined;
  if (match[4] === undefined) return date.valueOf();
  const [hour, minute, second] = [Number(match[4]), Number(match[5]), Number(match[6])];
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const fraction = Number((match[7] ?? "").padEnd(3, "0").slice(0, 3));
  let offsetMs = 0;
  const zone = match[8];
  if (zone === undefined) return undefined;
  if (zone !== "Z") {
    const digits = zone.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMinutes > 59) return undefined;
    offsetMs = (zone[0] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  }
  return date.valueOf() + ((hour * 60 + minute) * 60 + second) * 1000 + fraction - offsetMs;
}

const epoch = (iso: string | undefined): number | null => {
  const ms = iso === undefined ? undefined : isoToMs(iso);
  return ms !== undefined && ms >= 0 ? Math.floor(ms / 1000) : null;
};

/**
 * Mapped job in, wire facts + JD blob out. Only what the source stated is kept: no value is derived from
 * the text, so an unstated fact stays null and the reader judges from the facts and the description.
 */
export async function prepareJob(
  job: MappedJob,
  source: SourceConfig,
  sourceHash: string,
): Promise<PreparedJob> {
  const primary = job.locations.find((l) => l.primary) ?? job.locations[0];
  const title = cleanTitle(job.title);
  const extrasFit =
    new TextEncoder().encode(stableStringify(job.extras)).byteLength <= MAX_EXTRAS_BYTES;
  const extras = extrasFit ? job.extras : {};
  const text = new TextEncoder().encode(job.description);

  const columns = {
    postingId: job.postingId,
    title,
    url: job.url ?? null,
    applyUrl: job.applyUrl ?? null,
    locationText: primary ? excerpt(primary.text, 500) : null,
    city: placeName(primary?.city),
    region: placeName(primary?.region),
    countryCode: primary?.countryCode ?? null,
    workMode: job.workMode ?? null,
    department: job.department ?? null,
    team: job.team ?? null,
    employmentType: job.employmentType ?? null,
    requisitionId: job.requisitionId ?? null,
    postedAt: epoch(job.postedAt),
    sourceUpdatedAt: epoch(job.updatedAt),
    expiresAt: epoch(job.expiresAt),
    excerpt: excerpt(job.description),
    jdBytes: text.byteLength,
  };
  const facts = {
    platform: source.platform,
    locations: job.locations,
    compensation: job.compensation,
    experience: job.experience,
    extras,
  };
  const jdHash = await sha256(text);
  const bounded = boundFacts({
    ...columns,
    jdHash,
    dedupeKey: await dedupeKey({ company: source.company, title, jdHash }),
    sourceHash,
    facts,
  });
  if (!extrasFit) bounded.notes.push(`extras exceed ${MAX_EXTRAS_BYTES} bytes; dropped`);
  return { ...bounded, jd: await gzip(text) };
}
