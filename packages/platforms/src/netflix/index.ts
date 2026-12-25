import type { Json, JsonObject, Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { arr, id, num, obj, str } from "@tallo/contracts";
import { describe, locations, lookup, PostingGone, requireKey, rows, SchemaError } from "../kit.ts";

const API = "https://explore.jobs.netflix.net/api/apply/v2/jobs";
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

  async *list(source, ctx) {
    // Postings are yielded as they arrive, so a restarted pass must not yield the same id twice.
    const emitted = new Set<string>();
    const MAX_PASSES = 3;
    for (let pass = 1; pass <= MAX_PASSES; pass++) {
      const seen = new Set<string>();
      let total: number | undefined;
      let restart = false;
      for (let start = 0; ; start += PAGE) {
        const { data } = await ctx.http.getJson(pageUrl(source, start));
        const page = rows(obj(data).positions, "positions");
        const count = num(obj(data).count);
        if (count === undefined || !Number.isInteger(count) || count < 0)
          throw new SchemaError("Netflix listing has no valid count");
        // A count that moves while paging means the result order was not stable. Reading on could
        // silently skip a posting, so start over from the first page; a full stable pass is required
        // before claiming the listing is whole.
        if (total === undefined) total = count;
        else if (count !== total) {
          ctx.record({
            code: "pagination",
            message: `Netflix listing count changed from ${total} to ${count}`,
          });
          restart = true;
          break;
        }
        if (page.length > PAGE)
          throw new SchemaError(
            `Netflix page ${start} returned ${page.length} rows, more than ${PAGE}`,
          );

        if (page.length === 0) {
          if (seen.size !== total) {
            ctx.record({
              code: "pagination",
              message: `Netflix listing ended at ${seen.size} of ${total} postings (start ${start})`,
            });
            return { complete: false, emptyIsAuthoritative: false };
          }
          // The API 404s an unknown domain, so a 200 with count 0 really is an empty board.
          return { complete: true, emptyIsAuthoritative: true };
        }

        for (const job of page) {
          const postingId = id(job.id);
          if (!postingId || !/^\d+$/.test(postingId))
            throw new SchemaError(`Netflix posting at start ${start} has no numeric id`);
          if (seen.has(postingId)) {
            ctx.record({
              code: "pagination",
              message: `Netflix listing repeated posting ${postingId} at start ${start}`,
            });
            restart = true;
            break;
          }
          seen.add(postingId);
          if (!emitted.has(postingId)) {
            emitted.add(postingId);
            yield { id: postingId, listing: job };
          }
        }
        if (restart) break;

        if (seen.size > total) {
          ctx.record({
            code: "pagination",
            message: `Netflix listing returned ${seen.size} postings but reported ${total}`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
        if (seen.size === total) return { complete: true, emptyIsAuthoritative: true };
        if (page.length < PAGE) {
          ctx.record({
            code: "pagination",
            message: `Netflix short page at start ${start}: ${seen.size} of ${total} postings`,
          });
          return { complete: false, emptyIsAuthoritative: false };
        }
      }
    }
    return { complete: false, emptyIsAuthoritative: false };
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
