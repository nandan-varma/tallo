import type { Issue, Json, JsonObject, Platform, RawPosting, WorkMode } from "@tallo/contracts";
import { arr, id, isObject, num, obj, str } from "@tallo/contracts";
import {
  COMMON_WORK_MODES,
  describe,
  locations,
  lookup,
  PostingGone,
  SchemaError,
  workModeOf,
} from "../kit.ts";

/**
 * Eightfold "PCSX" career sites (Microsoft, Starbucks, Qualcomm, Morgan Stanley, Ericsson). The listing pages the
 * public `search` API (10 rows a request) to its end; a posting's text comes from one `position_details` call, made
 * only for postings whose search-row fingerprint changed. The listing is complete only when the pages end and the
 * number of distinct posting ids equals the count reported on the first page exactly. A count change between pages,
 * a short/empty page, a repeated id, a malformed page or a failed/refused request leaves the listing incomplete with
 * an issue, so nothing closes; postings still read are applied.
 */

/** Rows per `/api/pcsx/search` page. */
const PAGE = 10;

export interface EightfoldSite {
  /** Platform id (`microsoft`, `starbucks`). */
  id: string;
  /** Display name used in errors. */
  name: string;
  /** The careers host, e.g. `apply.careers.microsoft.com`. */
  host: string;
  /** The Eightfold domain, e.g. `microsoft.com`; the only valid source key. */
  domain: string;
  /**
   * Sort parameter sent to every `/api/pcsx/search` page (default `timestamp`). The API honours `timestamp` and
   * `relevance`; other `sort_by` values and `sort_order` are ignored. An empty string omits it.
   */
  sort?: string;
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
 * Source fields intentionally ignored: duplicate posting/relative links (`id`, `positionUrl`),
 * popularity/relevance counters (`stars`, `isHot`, `solrScore`), marketing widgets and duplicated
 * description highlights (`positionExtraDetails*`, `jdHighlight*`), and UI-only save/apply state
 * (`positionUserActions.isSaved`, `positionUserActions.applyAction.status`).
 */
export const IGNORED_FIELDS = [
  "id",
  "positionUrl",
  "stars",
  "isHot",
  "solrScore",
  "jdHighlight*",
  "positionExtraDetails*",
  "positionUserActions.isSaved",
  "positionUserActions.applyAction.status",
] as const;

/** Search-row fields that are stable enough to decide whether a posting's detail must be fetched again. */
const STABLE_ROW_FIELDS = [
  "id",
  "displayJobId",
  "name",
  "locations",
  "standardizedLocations",
  "postedTs",
  "department",
  "creationTs",
  "workLocationOption",
  "locationFlexibility",
  "atsJobId",
  "positionUrl",
  "efcustomTextJobfuntionAdvancefilterpcs",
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
  } as Partial<Issue> & { breaker?: boolean };
}

export function eightfold(site: EightfoldSite): Platform {
  const { name } = site;
  const origin = `https://${site.host}`;
  const sort = site.sort ?? "timestamp";
  const searchUrl = (start: number): string =>
    `${origin}/api/pcsx/search?domain=${site.domain}&query=&location=&start=${start}${sort ? `&sort_by=${encodeURIComponent(sort)}` : ""}`;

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
    version: 5,
    hosts: [site.host],
    validate(source) {
      if (source.key !== site.domain)
        throw new Error(`${name} source key must be ${site.domain}: ${source.key}`);
    },

    /**
     * Page `/api/pcsx/search` from start=0 in 10-row pages until the reported total is reached. Complete only when
     * the distinct id count equals the first page's count exactly and every page answered its expected size. A
     * previous count change, short page or transport failure records an issue and returns incomplete immediately;
     * postings already yielded are still applied by the engine, and an incomplete listing closes nothing.
     */
    async *list(_source, ctx) {
      const seen = new Set<string>();
      let total: number | undefined;
      let complete = true;
      for (let start = 0; ; start += PAGE) {
        if (total !== undefined && start >= total) break;
        let data: JsonObject;
        try {
          data = dataOf((await ctx.http.getJson(searchUrl(start))).data, `${name} search`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const meta = failureMeta(error);
          ctx.record({
            code: meta.breaker === true ? "blocked" : "pagination",
            message: `${name} search request at start ${start} failed: ${message}`,
            ...meta,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        const count = num(data.count);
        if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
          ctx.record({
            code: "pagination",
            message: `${name} search answer at start ${start} has no valid count`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        if (total === undefined) total = count;
        else if (count !== total) {
          ctx.record({
            code: "pagination",
            message: `${name} search count changed from ${total} to ${count} at start ${start}`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        if (!Array.isArray(data.positions) || !data.positions.every(isObject)) {
          ctx.record({
            code: "pagination",
            message: `${name} search answer at start ${start} has no positions array`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        const positions = data.positions as JsonObject[];
        const expected = Math.min(PAGE, total - start);
        if (positions.length === 0) {
          if (expected === 0 && seen.size === total) break;
          ctx.record({
            code: "pagination",
            message: `${name} search ended at start ${start} of ${total}`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        if (positions.length !== expected) {
          ctx.record({
            code: "pagination",
            message: `${name} search page at start ${start} returned ${positions.length} rows, expected ${expected} of ${total}`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        for (const row of positions) {
          const postingId = id(row.id);
          if (!postingId || !/^\d{1,20}$/.test(postingId)) {
            ctx.record({
              code: "pagination",
              message: `${name} search row at start ${start} has no numeric id`,
            });
            return { complete: false, emptyIsAuthoritative: false };
          }
          if (seen.has(postingId)) {
            complete = false;
            ctx.record({
              code: "pagination",
              message: `${name} search repeated position ${postingId} at start ${start}`,
            });
            continue;
          }
          seen.add(postingId);
          yield { id: postingId, listing: row } satisfies RawPosting;
          if (seen.size >= ctx.maxPostings) {
            ctx.record({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
            return { complete: false, emptyIsAuthoritative: false };
          }
        }
      }
      if (total === undefined) throw new SchemaError(`${name} search returned no page`);
      if (seen.size !== total) {
        complete = false;
        ctx.record({
          code: "pagination",
          message: `${name} search listed ${seen.size} distinct postings of ${total}`,
        });
      }
      return { complete, emptyIsAuthoritative: false };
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
     * Search rows carry postedTs and creationTs (no dedicated updated timestamp). The fingerprint is an explicit
     * allowlist of stable row fields, including both timestamps; ranking/counter fields (stars, solrScore, isHot)
     * and unknown additions do not trigger a detail fetch. Description-only edits are not visible in search.
     */
    fingerprint: (listing) => {
      const row = obj(listing);
      const stable: JsonObject = {};
      for (const key of STABLE_ROW_FIELDS) if (key in row) stable[key] = row[key] as Json;
      return stable;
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
        locations: locations(places.map((value) => ({ text: value }))),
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
