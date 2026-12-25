import { isoAlpha2 } from "@tallo/catalog";
import type { Issue, Json, JsonObject, Platform, RawPosting, WorkMode } from "@tallo/contracts";
import { arr, id, isObject, num, obj, str } from "@tallo/contracts";
import { XMLParser } from "fast-xml-parser";
import {
  COMMON_WORK_MODES,
  describe,
  locations,
  lookup,
  PostingGone,
  SchemaError,
  workModeOf,
  XML_ENTITIES,
} from "../kit.ts";

/**
 * The ISO country code ending one of Eightfold's `standardizedLocations` (`Sydney, NSW, AU`, or a bare `AU`), read
 * only from that exact shape and only when it is an assigned code. The site states it; nothing is parsed from prose.
 */
function standardizedCountry(value: unknown): string | undefined {
  const code = /^(?:[^,]+, [^,]+, )?([A-Z]{2})$/.exec(str(value) ?? "")?.[1];
  return code === undefined ? undefined : isoAlpha2(code);
}

/**
 * Eightfold "PCSX" career sites (Microsoft, Starbucks, Qualcomm, Morgan Stanley, Ericsson). Their search API pages 10
 * rows a request under a tight quota (Microsoft about 3 a minute, Qualcomm about 1 every 4 minutes after a burst), so
 * paging it to the end cannot finish in a run. The listing is the site's own sitemap, which names every open
 * posting with its last change, plus the newest search page, which carries the reported count and the postings too new
 * for the sitemap: two requests a board. It is complete only when the distinct ids equal that count exactly and the page
 * overlaps the sitemap; a stale sitemap, a failed search or a malformed answer leaves it incomplete with an issue, so nothing closes. A posting's
 * text comes from one `position_details` call (a superset of the search row), made only when its sitemap `lastmod`
 * changed; a 404 there means the posting is gone.
 */

export interface EightfoldSite {
  /** Platform id (`microsoft`, `starbucks`). */
  id: string;
  /** Display name used in errors. */
  name: string;
  /** The careers host, e.g. `apply.careers.microsoft.com`. */
  host: string;
  /** The Eightfold domain, e.g. `microsoft.com`; the only valid source key. */
  domain: string;
}

/** The sitemap's `<url>` entries, parsed in linear time (no regex scan over untrusted XML). */
const sitemapParser = new XMLParser({
  processEntities: XML_ENTITIES,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => name === "url",
});
/** A posting page: `/careers/job/<id>` or `/careers/job/<id>-<slug>`. */
const JOB_PATH = /^\/careers\/job\/(\d{1,20})(?:-[^/]*)?$/;

/** The postings a sitemap names on `host`, with their page link and last change, in sitemap order. */
function sitemapEntries(xml: string, host: string): Map<string, { url: string; lastmod?: string }> {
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

/** The data object of an Eightfold PCSX answer, whose envelope states its own status. */
function dataOf(answer: unknown, label: string): JsonObject {
  if (!isObject(answer)) throw new SchemaError(`${label} answer is not an object`);
  if (answer.status !== undefined && answer.status !== 200)
    throw new SchemaError(`${label} answer has status ${String(answer.status)}`);
  if (!isObject(answer.data)) throw new SchemaError(`${label} answer without data`);
  return answer.data;
}

const isoFromSeconds = (value: unknown): string | undefined => {
  const seconds = num(value);
  return seconds === undefined || seconds <= 0 ? undefined : new Date(seconds * 1000).toISOString();
};

const first = (value: unknown): string | undefined => str(arr(value)[0]);

/** A text the site states either as one string or as a one-item list. */
const text = (value: unknown): string | undefined => str(value) ?? first(value);

/** Pay text a site states per market (Starbucks), kept as the source wrote it. */
const PAY_FIELDS: [extra: string, field: string][] = [
  ["payRange", "efcustomTextPayRange"],
  ["payRangeNonRetail", "efcustomTextPayRangenonretail"],
  ["payRateRangeUs", "efcustomTextPayRateRangeUs"],
  ["payRateRangeCanada", "efcustomTextPayRateRangeCanada"],
  ["payRateRangeCanadaAlt", "efcustomTextPayraterangecanada"],
  ["payRateCanadaRetailHourly", "efcustomTextPcsPayrateCanadaRetailHourly"],
];

/** Eightfold's `workLocationOption` values. */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
};

/**
 * Source fields intentionally ignored: duplicate posting/relative links (`id`, `positionUrl`, the sitemap's `url`),
 * the sitemap's `lastmod` (it only decides whether the detail is fetched again), popularity/relevance counters
 * (`stars`, `isHot`, `solrScore`), marketing widgets and duplicated description highlights (`positionExtraDetails*`,
 * `jdHighlight*`), and UI-only save/apply state (`positionUserActions.isSaved`, `positionUserActions.applyAction.status`).
 */
export const IGNORED_FIELDS = [
  "id",
  "positionUrl",
  "url",
  "lastmod",
  "stars",
  "isHot",
  "solrScore",
  "jdHighlight*",
  "positionExtraDetails*",
  "positionUserActions.isSaved",
  "positionUserActions.applyAction.status",
] as const;

/** HTTP retry metadata carried by a failed search request, copied onto the recorded pagination issue. */
function failureMeta(error: unknown): Partial<Issue> & { breaker?: boolean } {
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

export function eightfold(site: EightfoldSite): Platform {
  const { name } = site;
  const origin = `https://${site.host}`;
  /** The newest page: its count is the site's own total, and its rows may be too new for the sitemap. */
  const newestUrl = `${origin}/api/pcsx/search?domain=${site.domain}&query=&location=&start=0&sort_by=timestamp`;
  const sitemapUrl = `${origin}/careers/sitemap.xml?domain=${site.domain}`;

  /** Only the site's own careers URL is linked. */
  const pageUrlOf = (value: unknown): string | undefined => {
    const link = str(value);
    if (!link) return undefined;
    try {
      const url = new URL(link);
      return url.protocol === "https:" && url.hostname === site.host ? url.href : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    id: site.id,
    version: 6,
    hosts: [site.host],
    validate(source) {
      if (source.key !== site.domain)
        throw new Error(`${name} source key must be ${site.domain}: ${source.key}`);
    },

    /**
     * The sitemap, then the newest search page. Each posting's listing is its search row when the page had it, with
     * the sitemap's `url` and `lastmod`. Complete only when the search answered, the distinct ids equal its count, and
     * the page overlaps the sitemap (or holds the whole board). The overlap proves the sitemap lags by less than a
     * page, so every posting it misses is on the page; without it, a stale sitemap that still names k closed postings
     * and misses k older-than-the-page new ones would match the count and age open postings toward closure.
     * A failed sitemap read throws (nothing is listed); a failed or malformed search page (the quota-bound request,
     * read last so its refusal cannot block the sitemap) still lists the sitemap, incomplete. Newest postings come
     * first, so a budget cut keeps them.
     */
    async *list(_source, ctx) {
      const xml = (await ctx.http.getText(sitemapUrl)).data;
      if (!xml.includes("<urlset")) throw new SchemaError(`${name} sitemap is not a urlset`);
      const entries = sitemapEntries(xml, site.host);
      let total: number | undefined;
      const rows = new Map<string, JsonObject>();
      try {
        const data = dataOf((await ctx.http.getJson(newestUrl)).data, `${name} search`);
        const count = num(data.count);
        const positions = Array.isArray(data.positions) ? data.positions : undefined;
        if (count === undefined || !Number.isSafeInteger(count) || count < 0 || !positions)
          throw new SchemaError(`${name} search answer has no valid count or positions`);
        for (const row of positions) {
          if (!isObject(row)) throw new SchemaError(`${name} search row has no numeric id`);
          const postingId = id(row.id);
          if (!postingId || !/^\d{1,20}$/.test(postingId))
            throw new SchemaError(`${name} search row has no numeric id`);
          rows.set(postingId, row);
        }
        total = count;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const meta = failureMeta(error);
        ctx.record({
          code: meta.breaker === true ? "blocked" : "pagination",
          message: `${name} newest search page failed: ${message}`,
          ...meta,
        });
        rows.clear();
      }
      const ids = [...new Set([...rows.keys(), ...entries.keys()])];
      let listed = 0;
      for (const postingId of ids) {
        const entry = entries.get(postingId);
        yield {
          id: postingId,
          listing: {
            ...rows.get(postingId),
            id: postingId,
            ...(entry?.url ? { url: entry.url } : {}),
            ...(entry?.lastmod ? { lastmod: entry.lastmod } : {}),
          },
        } satisfies RawPosting;
        if (++listed >= ctx.maxPostings && listed < ids.length) {
          ctx.record({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
          return { complete: false, emptyIsAuthoritative: false };
        }
      }
      if (total === undefined) return { complete: false, emptyIsAuthoritative: false };
      if (ids.length !== total) {
        ctx.record({
          code: "pagination",
          message: `${name} sitemap and newest search page list ${ids.length} distinct postings of ${total}`,
        });
        return { complete: false, emptyIsAuthoritative: false };
      }
      if (rows.size < total && ![...rows.keys()].some((postingId) => entries.has(postingId))) {
        ctx.record({
          code: "pagination",
          message: `${name} sitemap names none of the newest search page's ${rows.size} postings: it may lag by more than a page`,
        });
        return { complete: false, emptyIsAuthoritative: false };
      }
      return { complete: true, emptyIsAuthoritative: false };
    },

    async detail(_source, posting, ctx) {
      const url = `${origin}/api/pcsx/position_details?position_id=${encodeURIComponent(posting.id)}&domain=${site.domain}&hl=en`;
      try {
        return dataOf((await ctx.http.getJson(url)).data, `${name} position_details`);
      } catch (error) {
        // A closed position is a 404 while search may still list it for a while.
        if ((error as { status?: unknown } | null)?.status === 404)
          throw new PostingGone(`${name} position ${posting.id} is gone (404)`);
        throw error;
      }
    },

    /**
     * The sitemap's `lastmod` is the posting's last change, description edits included, so it alone decides whether
     * the detail is fetched again. A posting too new for the sitemap has none yet: it is fetched once more the day
     * the sitemap names it.
     */
    fingerprint: (listing) => {
      const row = obj(listing);
      return { id: str(row.id) ?? null, lastmod: str(row.lastmod) ?? null };
    },

    map({ id: postingId, listing, detail }) {
      const j = lookup(detail, listing);
      const url = pageUrlOf(j("publicUrl")) ?? `${origin}/careers/job/${postingId}`;
      const applyAction = obj(obj(j("positionUserActions")).applyAction);
      const directApplyUrl = str(applyAction.applyUrl);
      const employmentType = first(j("efcustomTextEmploymentType"));
      const timeType = first(j("efcustomTextTextTimeType"));
      const jobFunctionLevel1 = first(j("efcustomTextJobFunctionLevel1"));
      const advancedJobFunction = first(j("efcustomTextJobfuntionAdvancefilterpcs"));
      const extras: JsonObject = {};
      const put = (key: string, value: Json | undefined) => {
        if (value !== undefined) extras[key] = value;
      };
      put("roleType", first(j("efcustomTextRoletype")));
      put("workSite", first(j("efcustomTextWorkSite")));
      put("requiredTravel", first(j("efcustomTextRequiredTravel")));
      put("profession", first(j("efcustomTextCurrentProfession")));
      put("discipline", first(j("efcustomTextTaDisciplineName")));
      put("jobFunction", jobFunctionLevel1 ?? advancedJobFunction);
      put("jobSubFunction", first(j("efcustomTextJobFunctionLevel2")));
      put("hiringBand", first(j("efcustomTextPositionHiringBand")));
      put("jobLevel", first(j("efcustomTextPcsPostingJobLevel")));
      put("bonus", first(j("efcustomTextPositionBonus")));
      put("brand", text(j("efcustomTextPositionBrand")));
      put("positionRemote", text(j("efcustomTextPositionRemote")));
      for (const [key, field] of PAY_FIELDS) put(key, text(j(field)));
      put("locationFlexibility", str(j("locationFlexibility")));
      put("workLocationOption", str(j("workLocationOption")));
      put("createdAt", isoFromSeconds(j("creationTs")));
      put("displayJobId", str(j("displayJobId")));
      const standardized = arr(j("standardizedLocations"));
      if (standardized.length > 0) put("standardizedLocations", standardized);
      const locationValues = arr(j("locations"));
      const singleLocation = str(j("location"));
      const places =
        locationValues.length > 0
          ? locationValues
          : singleLocation === undefined
            ? []
            : [singleLocation];
      return {
        postingId,
        title: str(j("name")) ?? "",
        url,
        applyUrl: directApplyUrl ?? url,
        description: describe(j("jobDescription")),
        // `standardizedLocations` is the site's normalized form of `locations`, entry for entry; it carries the
        // country code, so a place takes it only when both lists have the same length.
        locations: locations(
          places.map((value, i) => {
            const countryCode =
              standardized.length === places.length
                ? standardizedCountry(standardized[i])
                : undefined;
            return { text: value, ...(countryCode ? { hints: { countryCode } } : {}) };
          }),
        ),
        workMode: workModeOf(j("workLocationOption"), WORK_MODES),
        department: str(j("department")),
        employmentType: employmentType ?? timeType,
        requisitionId: str(j("atsJobId")),
        postedAt: isoFromSeconds(j("postedTs")),
        expiresAt: isoFromSeconds(arr(j("efcustomIntExtPostExpDate"))[0]),
        compensation: [],
        experience: [],
        extras,
      };
    },
  };
}
