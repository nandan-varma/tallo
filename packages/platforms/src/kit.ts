import { htmlToText, isoToMs, sourceLocation } from "@tallo/catalog";
import type {
  CollectContext,
  HttpResponse,
  Issue,
  JobLocation,
  Json,
  JsonObject,
  Listing,
  Money,
  PayInterval,
  RawPosting,
  SourceConfig,
  WorkMode,
} from "@tallo/contracts";
import { arr, isObject, num, obj, str } from "@tallo/contracts";
import { XMLParser } from "fast-xml-parser";
import type { HTMLElement } from "node-html-parser";

/**
 * Bound entity work across every value in one XML response. Escaped HTML in a large feed (every `&lt;` and `&amp;`
 * in thousands of descriptions) is a legitimate expansion count well over 100k, so the cap is 1M: still a hard stop
 * for an entity bomb, and the response size cap bounds real feeds long before it.
 */
export const XML_ENTITIES = { maxTotalExpansions: 1_000_000 };

/** Sitemap `<url>` entries, parsed in linear time (no regex scan over untrusted XML). */
const sitemapParser = new XMLParser({
  processEntities: XML_ENTITIES,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => name === "url",
});

/** A job page: `/careers/job/<id>` or `/careers/job/<id>-<slug>`. */
const JOB_PATH = /^\/careers\/job\/(\d{1,20})(?:-[^/]*)?$/;

/** The postings an Eightfold sitemap names on `host`, with their page link and last change, in sitemap order. */
export function sitemapEntries(
  xml: string,
  host: string,
): Map<string, { url: string; lastmod?: string }> {
  const entries = new Map<string, { url: string; lastmod?: string }>();
  for (const entry of arr(obj(obj(sitemapParser.parse(xml)).urlset).url)) {
    const url = str(obj(entry).loc);
    if (!url || !URL.canParse(url)) continue;
    const parsed = new URL(url);
    const postingId = parsed.hostname === host ? JOB_PATH.exec(parsed.pathname)?.[1] : undefined;
    if (!postingId || entries.has(postingId)) continue;
    const lastmod = str(obj(entry).lastmod);
    entries.set(postingId, lastmod ? { url, lastmod } : { url });
  }
  return entries;
}

/** HTTP retry metadata carried by a failed listing request, copied onto a recorded pagination issue. */
export function failureMeta(error: unknown): Partial<Issue> & { breaker?: boolean } {
  const raw = error as {
    kind?: unknown;
    status?: unknown;
    retryable?: unknown;
    retryAfterMs?: unknown;
    host?: unknown;
    breaker?: unknown;
  } | null;
  const rawStatus = typeof raw?.status === "number" ? raw.status : undefined;
  const status =
    rawStatus !== undefined && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const retryable =
    raw?.kind === "network" ||
    (status !== undefined && (status === 408 || status === 409 || status === 429 || status >= 500));
  return {
    ...(status === undefined ? {} : { status }),
    retryable,
    ...(typeof raw?.retryAfterMs === "number" ? { retryAfterMs: raw.retryAfterMs } : {}),
    ...(typeof raw?.host === "string" ? { host: raw.host } : {}),
    ...(raw?.breaker === true ? { breaker: true } : {}),
  };
}

/** A source label embedded inside generated HTML is text, never markup. */
export const htmlText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The source answered, but not in the shape we know. Aborts the run; never implies closure. */
export class SchemaError extends Error {}

/**
 * A posting the source no longer has (a job page that redirects to "not found", an expired id still listed by a
 * sitemap). The engine drops it from the listing instead of failing the details phase, so a board that carries a
 * stale id still finishes; the posting closes by the usual absence rule.
 */
export class PostingGone extends Error {}

export function rows(value: unknown, label: string): JsonObject[] {
  if (!Array.isArray(value) || !value.every(isObject))
    throw new SchemaError(`Expected array of objects at ${label}`);
  return value;
}

/**
 * GET a whole-board listing, conditional on the stored validator when there is one. Only for hosts
 * verified to answer `If-None-Match` with 304 (see docs/platforms.md); the answer is either the full
 * listing (200) or "unchanged" (304, no body).
 */
export function conditional(ctx: CollectContext, url: string): Promise<HttpResponse> {
  return ctx.http.getJson(url, {
    ...(ctx.validator ? { headers: { "if-none-match": ctx.validator } } : {}),
    okStatuses: [304],
  });
}

/** The listing result for a 304: the board is as it was at the last complete run; nothing is yielded. */
export function notModified(ctx: CollectContext): Listing {
  if (!ctx.validator)
    throw new SchemaError("304 answered a listing request that sent no validator");
  return {
    complete: true,
    emptyIsAuthoritative: false,
    notModified: true,
    validator: ctx.validator,
  };
}

export function requireKey(source: SourceConfig, pattern = /^[A-Za-z0-9][\w.-]*$/): void {
  if (!pattern.test(source.key)) throw new Error(`Invalid ${source.platform} key: ${source.key}`);
}

export const isoFromMs = (ms: unknown): string | undefined =>
  typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;

/** The first candidate that is a strict ISO 8601 date or instant (see `isoToMs`). */
export const firstIso = (...candidates: (string | undefined)[]): string | undefined =>
  candidates.find((value) => value !== undefined && isoToMs(value) !== undefined);

/**
 * Exact work-mode labels reviewed against stored source data: single-mode labels only, trimmed and
 * case-insensitive. Platforms spread this into their own field vocabulary and add source-specific labels.
 */
export const COMMON_WORK_MODES: Readonly<Record<string, WorkMode>> = {
  remote: "remote",
  "fully remote": "remote",
  "remote - us": "remote",
  "remote (us)": "remote",
  hybrid: "hybrid",
  "hybrid (nyc)": "hybrid",
  "hybrid (travel-required)": "hybrid",
  onsite: "onsite",
  "on-site": "onsite",
  "on site": "onsite",
  on_site: "onsite",
  "on-site (us)": "onsite",
  "in office": "onsite",
  "in-office": "onsite",
  in_office: "onsite",
  inoffice: "onsite",
  "in person": "onsite",
  "in-person": "onsite",
  in_person: "onsite",
  inperson: "onsite",
};

/**
 * The work mode of one source field, only when its exact value is in that field's closed vocabulary
 * (case-insensitive, surrounding whitespace ignored). Anything else is unknown; no words are extracted
 * from the value and no negation is interpreted. Callers keep the raw value in `extras`.
 */
export function workModeOf(
  value: unknown,
  vocabulary: Readonly<Record<string, WorkMode>>,
): WorkMode | undefined {
  const label = str(value)?.trim().toLowerCase();
  return label !== undefined && Object.hasOwn(vocabulary, label) ? vocabulary[label] : undefined;
}

/** Description text from HTML fragments, in order. Fragments may be missing. */
export function describe(...html: unknown[]): string {
  return htmlToText(
    html
      .map((h) => str(h))
      .filter(Boolean)
      .join("\n"),
  );
}

/** Description text from HTML that the source escaped once as text (Greenhouse's JSON `content`). */
export function describeEscaped(...html: unknown[]): string {
  return htmlToText(
    html
      .map((h) => str(h))
      .filter(Boolean)
      .join("\n"),
    { decodeEntities: true },
  );
}

/**
 * Distinct places the source listed, split at its own `;` and `|` separators. Structure comes only from
 * the source's fields (`hints`). The first place is primary.
 */
export function locations(
  entries: { text: unknown; hints?: Partial<JobLocation> }[],
): JobLocation[] {
  const seen = new Set<string>();
  const out: JobLocation[] = [];
  for (const { text, hints } of entries) {
    let first = true;
    for (const piece of (str(text) ?? "").split(/[;|]/)) {
      const part = piece.trim();
      const key = part.toLowerCase();
      if (!part || seen.has(key)) continue;
      seen.add(key);
      out.push(
        sourceLocation(
          part,
          first
            ? { ...hints, ...(out.length === 0 ? { primary: true } : {}) }
            : out.length === 0
              ? { primary: true }
              : {},
        ),
      );
      first = false;
    }
  }
  return out;
}

/** The entries whose value is neither undefined nor null; `extras` must stay JSON. */
export const definedOnly = (fields: Record<string, Json | undefined>): JsonObject =>
  Object.fromEntries(Object.entries(fields).filter((e): e is [string, Json] => e[1] != null));

/** The non-empty strings of an array, in order. */
export const strings = (value: unknown): string[] =>
  arr(value)
    .map((entry) => str(entry))
    .filter((entry): entry is string => entry !== undefined);

/** `{name: value}` view of an array of `{name|label, value}` entries. */
export function pairs(list: unknown, nameKey: string, valueKey: string): JsonObject {
  const out: JsonObject = {};
  for (const item of arr(list)) {
    const name = str(obj(item)[nameKey]);
    const value = obj(item)[valueKey];
    if (name && value !== undefined && value !== null) out[name] = value;
  }
  return out;
}

/**
 * Field reader over layered payloads (first non-null wins). Reads stay explicit, so
 * `tallo verify` can tell which source fields a mapper really uses.
 */
export const lookup =
  (...layers: unknown[]) =>
  (key: string): Json | undefined => {
    for (const layer of layers) {
      const value = obj(layer)[key];
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };

/** A fact the source stated as text; an empty string is "not stated". */
export const stated = (value: unknown): string | undefined => str(value) || undefined;

/**
 * The parsed JSON of every `<script>` under `root` that matches `selector`; scripts that are not JSON are skipped.
 * A script body is raw text: `rawText` is read, never `text`, because `text` decodes entities and a `&quot;` inside a
 * JSON string then becomes a bare quote that breaks the JSON (a third of Kaiser's postings failed that way).
 */
export function jsonScripts(root: HTMLElement, selector: string): Json[] {
  const found: Json[] = [];
  for (const script of root.querySelectorAll(selector)) {
    const value = parseJsonLoosely(script.rawText);
    if (value !== undefined) found.push(value);
  }
  return found;
}

/**
 * JSON.parse, and when that fails, once more with the raw control characters inside strings escaped. Browsers and
 * search engines accept a tab or a newline inside a JSON-LD string (Kaiser's job descriptions carry both), strict JSON
 * does not. Only the characters the source wrote are kept; nothing is added or guessed. Undefined when it still fails.
 */
export function parseJsonLoosely(text: string): Json | undefined {
  try {
    return JSON.parse(text) as Json;
  } catch {
    try {
      return JSON.parse(escapeControlCharsInStrings(text)) as Json;
    } catch {
      return undefined;
    }
  }
}

function escapeControlCharsInStrings(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inString && ch === "\\") {
      out += ch + (text[++i] ?? "");
      continue;
    }
    if (ch === '"') inString = !inString;
    out += inString && ch < " " ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}` : ch;
  }
  return out;
}

const JSON_LD_INTERVALS: Record<string, PayInterval> = {
  YEAR: "year",
  MONTH: "month",
  WEEK: "week",
  DAY: "day",
  HOUR: "hour",
};

const listOf = (raw: Json | undefined): Json[] => (Array.isArray(raw) ? raw : raw ? [raw] : []);

/** schema.org MonetaryAmount/QuantitativeValue pay entries from a JobPosting's `baseSalary`. */
export function jsonLdMoney(raw: Json | undefined): Money[] {
  const entries = listOf(raw);
  return entries.flatMap((entry) => {
    const salary = obj(entry);
    const currency = str(salary.currency);
    const rawValue = salary.value;
    const scalarValue =
      rawValue === null || typeof rawValue === "object" ? undefined : num(rawValue);
    const value = obj(rawValue);
    const min = num(value.minValue) ?? scalarValue;
    const max = num(value.maxValue) ?? scalarValue;
    const exact = num(value.value);
    const interval = JSON_LD_INTERVALS[str(value.unitText)?.toUpperCase() ?? ""] ?? "unknown";
    if (min === undefined && max === undefined && exact === undefined) return [];
    return [
      {
        min: min ?? exact,
        max: max ?? exact,
        currency,
        interval,
        component: "base" as const,
      },
    ];
  });
}

/** One HTML fragment or an array of them, as strings, in source order. */
export function htmlFragments(raw: Json | undefined): string[] {
  return listOf(raw).flatMap((value) => str(value) ?? []);
}

/** schema.org applicant location requirement names (country/state objects). */
export function applicantRegions(raw: Json | undefined): string[] {
  return listOf(raw).flatMap((entry) => str(obj(entry).name) ?? []);
}

/** The page's schema.org `JobPosting` JSON-LD, or undefined when it publishes none. */
export function jobPostingLd(root: HTMLElement): JsonObject | undefined {
  return jsonScripts(root, 'script[type="application/ld+json"]').find(
    (value): value is JsonObject => isObject(value) && value["@type"] === "JobPosting",
  );
}

/**
 * The capture groups of every match of a global `pattern` in `text`, as strings (a group that did not take part is
 * ""). Destructure with defaults: `for (const [url = "", id = ""] of captureGroups(JOB_URL, xml))`.
 */
export function* captureGroups(pattern: RegExp, text: string): Generator<string[]> {
  for (const match of text.matchAll(pattern)) yield match.slice(1).map((group) => group ?? "");
}

/**
 * Passes on each posting once, in order, and stops with an incomplete listing at `ctx.maxPostings`. For a listing read
 * from a sitemap or a feed, where a posting can appear twice and the whole file is one read: `yield*` it, and the
 * returned `complete` is false only when the budget cut the listing short; `listed` counts the distinct postings.
 */
export async function* uniqueWithinBudget(
  postings: AsyncIterable<RawPosting> | Iterable<RawPosting>,
  ctx: CollectContext,
): AsyncGenerator<RawPosting, { complete: boolean; listed: number }> {
  const seen = new Set<string>();
  for await (const posting of postings) {
    if (seen.has(posting.id)) continue;
    seen.add(posting.id);
    yield posting;
    if (seen.size >= ctx.maxPostings) {
      ctx.record({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
      return { complete: false, listed: seen.size };
    }
  }
  return { complete: true, listed: seen.size };
}
