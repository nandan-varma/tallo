import type { Json, JsonObject, Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { arr, id, num, obj, str } from "@tallo/contracts";
import {
  describe,
  failureMeta,
  locations,
  lookup,
  PostingGone,
  requireKey,
  rows,
  SchemaError,
  sitemapEntries,
} from "../kit.ts";

const HOST = "explore.jobs.netflix.net";
const API = `https://${HOST}/api/apply/v2/jobs`;
const SITEMAP = `https://${HOST}/careers/sitemap.xml`;
/** The public board answers at most 10 rows per request, whatever `num` asks for. */
const PAGE = 10;
/** Netflix's Eightfold domain. The API answers 404 for a domain it does not know. */
const DOMAIN = "netflix.com";

export const WORK_MODES: Record<string, WorkMode> = {
  onsite: "onsite",
  remote: "remote",
  remotelocal: "remote",
  remoteglobal: "remote",
  hybrid: "hybrid",
};

/** Netflix's own Work Type values, reduced to their punctuation-free form. */
function workModeOf(value: unknown): WorkMode | undefined {
  const normalized = str(value)
    ?.toLowerCase()
    .replace(/[^a-z]/g, "");
  return normalized ? WORK_MODES[normalized] : undefined;
}

const pageUrl = (source: SourceConfig, start: number) =>
  `${API}?domain=${encodeURIComponent(source.key)}&start=${start}&num=${PAGE}`;
const sitemapUrl = (source: SourceConfig) => `${SITEMAP}?domain=${encodeURIComponent(source.key)}`;

/** Netflix states t_create/t_update in epoch seconds. */
const isoFromSeconds = (value: unknown): string | undefined => {
  const seconds = num(value);
  return seconds === undefined || seconds < 0 ? undefined : new Date(seconds * 1000).toISOString();
};

/**
 * The detail's structured `posting_date` is the date the employer page states (MM-DD-YYYY).
 * `t_create` can be older when a role is reposted, so prefer the stated date when it parses.
 */
const postingDate = (value: unknown): string | undefined => {
  const m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(str(value) ?? "");
  if (!m) return undefined;
  const [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return undefined;
  return date.toISOString();
};

const firstString = (value: unknown): string | undefined =>
  arr(value)
    .map((item) => str(item))
    .find((item): item is string => item !== undefined);

/**
 * Source fields intentionally ignored: duplicate posting/locale ids (`id`, `id_locale`), popularity
 * counters (`hot`, `stars`), visibility/UI flags (`isPrivate`, `hideUploadResumeOption`), custom-field
 * display metadata (`custom_JD.display*`, `custom_JD.enable`) and marketing/notice blocks (`urls*`,
 * `preApplyInfoBanner*`).
 */
export const IGNORED_FIELDS = [
  "id",
  "url",
  "lastmod",
  "hot",
  "stars",
  "id_locale",
  "isPrivate",
  "hideUploadResumeOption",
  "custom_JD.display*",
  "custom_JD.enable",
  "urls*",
  "preApplyInfoBanner*",
] as const;

export const netflix: Platform = {
  id: "netflix",
  version: 3,
  hosts: ["explore.jobs.netflix.net"],
  validate(source) {
    requireKey(source);
    if (source.key !== DOMAIN)
      throw new Error(`Netflix source key must be ${DOMAIN}: ${source.key}`);
  },

  /**
   * The site's sitemap names every open posting with its last change, then the first apply search page carries the
   * reported count and ten rows. Two requests a board, like the Eightfold sites: paging the apply API by ten rows
   * reordered under the run (repeating ids) and hit 429 after about 25 pages. The apply API has no working
   * newest-by-creation sort: on 2026-12-25 `sort_by=timestamp` and `sort_by=relevance` returned the same rows and
   * order as no sort at all, with a 2024-07-23-created row ahead of 2026-12-22 rows. So the page cannot bound how far
   * the sitemap lags; it is complete only when the page holds the whole board (its rows equal the count exactly),
   * and a board larger than ten postings stays incomplete until a reliable newest sort exists. A zero count with
   * sitemap entries stays incomplete. A failed sitemap read throws; a failed search page still lists the sitemap,
   * incomplete.
   */
  async *list(source, ctx) {
    const xml = (await ctx.http.getText(sitemapUrl(source))).data;
    if (!xml.includes("<urlset")) throw new SchemaError("Netflix sitemap is not a urlset");
    const entries = sitemapEntries(xml, HOST);
    let total: number | undefined;
    const searchRows = new Map<string, JsonObject>();
    try {
      const data = obj((await ctx.http.getJson(pageUrl(source, 0))).data);
      const count = num(data.count);
      const positions = rows(data.positions, "positions");
      if (count === undefined || !Number.isSafeInteger(count) || count < 0)
        throw new SchemaError("Netflix listing has no valid count");
      if (positions.length > PAGE)
        throw new SchemaError(
          `Netflix page 0 returned ${positions.length} rows, more than ${PAGE}`,
        );
      for (const row of positions) {
        const postingId = id(row.id);
        if (!postingId || !/^\d+$/.test(postingId))
          throw new SchemaError("Netflix search row has no numeric id");
        searchRows.set(postingId, row);
      }
      total = count;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const meta = failureMeta(error);
      ctx.record({
        code: meta.breaker === true ? "blocked" : "pagination",
        message: `Netflix newest search page failed: ${message}`,
        ...meta,
      });
      searchRows.clear();
    }
    const ids = [...new Set([...searchRows.keys(), ...entries.keys()])];
    let listed = 0;
    for (const postingId of ids) {
      const entry = entries.get(postingId);
      yield {
        id: postingId,
        listing: {
          ...searchRows.get(postingId),
          id: postingId,
          ...(entry?.url ? { url: entry.url } : {}),
          ...(entry?.lastmod ? { lastmod: entry.lastmod } : {}),
        },
      };
      if (++listed >= ctx.maxPostings && listed < ids.length) {
        ctx.record({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
        return { complete: false, emptyIsAuthoritative: false };
      }
    }
    if (total === undefined) return { complete: false, emptyIsAuthoritative: false };
    if (searchRows.size > total) {
      ctx.record({
        code: "pagination",
        message: `Netflix search page returned ${searchRows.size} postings but reported ${total}`,
      });
      return { complete: false, emptyIsAuthoritative: false };
    }
    if (searchRows.size !== total) {
      ctx.record({
        code: "pagination",
        message: `Netflix newest search page holds ${searchRows.size} of ${total} postings; its order is not by creation, so the sitemap lag cannot be bounded`,
      });
      return { complete: false, emptyIsAuthoritative: false };
    }
    if (total === 0 && ids.length !== 0) {
      ctx.record({
        code: "pagination",
        message: `Netflix sitemap still lists ${ids.length} postings of a board whose search reports 0`,
      });
      return { complete: false, emptyIsAuthoritative: false };
    }
    // The API 404s an unknown domain, so a 200 with count 0 really is an empty board.
    return { complete: true, emptyIsAuthoritative: true };
  },

  /**
   * The sitemap's `lastmod` is the posting's last change, so it alone decides whether the detail is fetched again.
   * A posting too new for the sitemap has none yet: it is fetched once more the day the sitemap names it.
   */
  fingerprint: (listing) => {
    const row = obj(listing);
    return { id: str(row.id) ?? null, lastmod: str(row.lastmod) ?? null };
  },

  /** The listing carries no description; the job endpoint adds it plus the structured custom fields. */
  async detail(source, posting, ctx) {
    try {
      return (
        await ctx.http.getJson(
          `${API}/${encodeURIComponent(posting.id)}?domain=${encodeURIComponent(source.key)}`,
        )
      ).data;
    } catch (error) {
      // A posting withdrawn after the listing was read answers 404 "Job with ID ... not found" (checked live).
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`Netflix posting ${posting.id} is gone (404)`);
      throw error;
    }
  },

  map({ id: postingId, listing, detail }) {
    const j = lookup(detail, listing);
    const fields = obj(obj(j("custom_JD")).data_fields);
    const jobReqId = firstString(fields.job_req_id);
    const postingDateText = firstString(fields.posting_date);
    const team = firstString(fields.team);
    const workType = firstString(fields.work_type);
    const requisitionType = firstString(fields.requisition_type);
    const custom: JsonObject = {};
    const putField = (key: string, value: string | undefined) => {
      if (value !== undefined) custom[key] = [value];
    };
    putField("job_req_id", jobReqId);
    putField("posting_date", postingDateText);
    putField("team", team);
    putField("work_type", workType);
    putField("requisition_type", requisitionType);
    const canonical = str(j("canonicalPositionUrl"));
    const postingName = str(j("posting_name"));
    const name = str(j("name"));
    const atsJobId = str(j("ats_job_id"));
    const displayJobId = str(j("display_job_id"));
    const posted = postingDate(postingDateText);
    const created = isoFromSeconds(j("t_create"));
    const updated = isoFromSeconds(j("t_update"));
    const locationValues = arr(j("locations"));
    const singleLocation = str(j("location"));
    const places =
      locationValues.length > 0
        ? locationValues
        : singleLocation === undefined
          ? []
          : [singleLocation];
    const extras: JsonObject = {};
    const put = (key: string, value: Json | undefined) => {
      if (value !== undefined) extras[key] = value;
    };
    put("businessUnit", str(j("business_unit")));
    put("sourceType", str(j("type")));
    put("locale", str(j("locale")));
    put("locationFlexibility", str(j("location_flexibility")));
    put("medallionProgram", str(j("medallionProgram")));
    if (Object.keys(custom).length) extras.customFields = custom;
    return {
      postingId,
      title: postingName ?? name ?? "",
      url: canonical,
      // Eightfold's canonical job page is the employer's application page (with the apply form).
      applyUrl: canonical,
      description: describe(j("job_description")),
      locations: locations(places.map((text) => ({ text }))),
      workMode: workModeOf(j("work_location_option")) ?? workModeOf(workType),
      department: str(j("department")) ?? team,
      requisitionId: atsJobId ?? displayJobId ?? jobReqId,
      postedAt: posted ?? created,
      updatedAt: updated,
      // Netflix states pay in the description text, not in a structured field.
      compensation: [],
      experience: [],
      extras,
    };
  },
};
