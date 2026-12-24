import type { Json, JsonObject, Money, Platform, RawPosting } from "@tallo/contracts";
import { arr, isObject, num, obj, str } from "@tallo/contracts";
import { definedOnly, describe, locations, lookup, SchemaError } from "../kit.ts";

/**
 * TikTok careers (lifeattiktok.com). The board is one public supplier search: a JSON POST returning up to 200
 * complete postings per page, with the description and requirements inline. The API host publishes an empty
 * robots.txt and lifeattiktok.com allows its paths (only `/referral/` is disallowed), so the listing call is
 * read directly. Source key is the single fixed board, `tiktok`.
 *
 * The listing states no posting date, pay, work mode or apply URL. The job page is `/search/<id>` and the
 * site's own Apply Now button on that page points at `/resume/<id>/apply`; both are built from the posting id.
 */
const API = "https://api.lifeattiktok.com/api/v1/public/supplier/search/job/posts";
const PAGE = 200;
const HEADERS = { "website-path": "tiktok" };
const PAGE_URL = "https://lifeattiktok.com/search/";
const APPLY_URL = "https://lifeattiktok.com/resume/";

/** The request body the site's search makes (all filters empty). */
const searchBody = (offset: number): JsonObject => ({
  recruitment_id_list: [],
  job_category_id_list: [],
  subject_id_list: [],
  location_code_list: [],
  keyword: "",
  limit: PAGE,
  offset,
});

/** A short scalar fact, copied verbatim; longer text and containers stay unrecorded. */
const scalar = (value: unknown): Json | undefined => {
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string" && value.length <= 500) return value;
  return undefined;
};

/**
 * Stated labels from a list of strings or localized objects. Only the allowlisted label keys
 * (`name`, `en_name`, `i18n_name`) are read; any other key (a future recruiter/contact field) stays unread.
 */
function labelList(value: unknown): string[] | undefined {
  const out: string[] = [];
  for (const entry of arr(value)) {
    if (typeof entry === "string") {
      const text = str(entry);
      if (text) out.push(text);
      continue;
    }
    const row = obj(entry);
    const enName = str(row.en_name);
    const plainName = str(row.name);
    const i18nName = str(row.i18n_name);
    const label = enName ?? plainName ?? i18nName;
    if (label) out.push(label);
  }
  return out.length > 0 ? out : undefined;
}

/** A stated department label: only the allowlisted localized-name keys are read. */
function departmentInfo(value: unknown): JsonObject | undefined {
  const row = obj(value);
  const info = definedOnly({
    name: str(row.name),
    en_name: str(row.en_name),
    i18n_name: str(row.i18n_name),
  });
  return Object.keys(info).length > 0 ? info : undefined;
}

/** Stated object/value pairs: only `name`, scalar `value` and localized-name keys are read. */
function objectValueList(value: unknown): JsonObject[] | undefined {
  const out: JsonObject[] = [];
  for (const entry of arr(value)) {
    const row = obj(entry);
    const item = definedOnly({
      name: str(row.name),
      value: scalar(row.value),
      en_name: str(row.en_name),
      i18n_name: str(row.i18n_name),
    });
    if (Object.keys(item).length > 0) out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

/** `city_info` is a linked list from city (location_type 3) through region (2) to country (1). */
function placeOf(value: unknown): {
  text?: string;
  city?: string;
  region?: string;
  country?: string;
} {
  const names: string[] = [];
  let city: string | undefined;
  let region: string | undefined;
  let country: string | undefined;
  let node: unknown = value;
  for (let depth = 0; depth < 5 && isObject(node); depth++) {
    const item = obj(node);
    const enName = str(item.en_name);
    const plainName = str(item.name);
    const i18nName = str(item.i18n_name);
    const name = enName ?? plainName ?? i18nName;
    if (name) {
      if (names[names.length - 1] !== name) names.push(name);
      const type = num(item.location_type);
      if (type === 3 && city === undefined) city = name;
      else if (type === 2 && region === undefined) region = name;
      else if (type === 1 && country === undefined) country = name;
    }
    node = item.parent;
  }
  return names.length > 0 ? { text: names.join(", "), city, region, country } : {};
}

/** Duplicate posting id, internal location/category/subject ids and an empty parent slot. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.city_info.code",
  "listing.city_info.parent.code",
  "listing.city_info.parent.parent.code",
  "listing.job_category.id",
  "listing.job_category.parent.id",
  "listing.job_category.parent.parent",
  "listing.job_subject.id",
] as const;

export const tiktok: Platform = {
  id: "tiktok",
  version: 2,
  hosts: ["api.lifeattiktok.com"],
  validate(source) {
    if (source.key !== "tiktok") throw new Error(`TikTok source key must be tiktok: ${source.key}`);
  },

  async *list(_source, ctx) {
    const seen = new Set<string>();
    let total: number | undefined;
    let complete = true;
    for (let offset = 0; ; ) {
      if (total !== undefined && offset >= total) break;
      const response = await ctx.http.postJson(API, searchBody(offset), { headers: HEADERS });
      const answer = obj(response.data);
      if (answer.code !== 0)
        throw new SchemaError(`TikTok listing answered code ${String(answer.code)}`);
      const data = obj(answer.data);
      const count = num(data.count);
      if (count === undefined || !Number.isInteger(count) || count < 0)
        throw new SchemaError("TikTok listing has no valid count");
      if (!Array.isArray(data.job_post_list))
        throw new SchemaError("TikTok listing has no job_post_list");
      if (!data.job_post_list.every(isObject))
        throw new SchemaError("TikTok listing row is not an object");
      const page = data.job_post_list as JsonObject[];
      if (total === undefined) total = count;
      else if (count !== total) {
        complete = false;
        ctx.record({
          code: "pagination",
          message: `TikTok listing count changed from ${total} to ${count} at offset ${offset}`,
        });
        total = Math.max(total, count);
      }
      if (page.length === 0) {
        if (offset < total) {
          complete = false;
          ctx.record({
            code: "pagination",
            message: `TikTok listing ended at offset ${offset} of ${total}`,
          });
        }
        break;
      }
      if (page.length < PAGE && offset + page.length < total) {
        complete = false;
        ctx.record({
          code: "pagination",
          message: `TikTok listing short page (${page.length}) at offset ${offset} of ${total}`,
        });
      }
      for (const row of page) {
        const postingId = str(row.id);
        if (!postingId || !/^\d+$/.test(postingId))
          throw new SchemaError(`TikTok posting at offset ${offset} has no numeric id`);
        if (seen.has(postingId)) {
          complete = false;
          ctx.record({
            code: "pagination",
            message: `TikTok listing repeated posting ${postingId} at offset ${offset}`,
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
      offset += page.length;
    }
    if (total === undefined) throw new SchemaError("TikTok listing returned no page");
    if (seen.size < total) {
      complete = false;
      ctx.record({
        code: "pagination",
        message: `TikTok listing saw ${seen.size} of ${total} reported postings`,
      });
    }
    return { complete, emptyIsAuthoritative: true };
  },

  map({ id: postingId, listing }) {
    const j = lookup(listing);
    const category = obj(j("job_category"));
    const categoryEn = str(category.en_name);
    const categoryPlain = str(category.name);
    const categoryI18n = str(category.i18n_name);
    const categoryName = categoryEn ?? categoryPlain ?? categoryI18n;
    const categoryParent = obj(category.parent);
    const parentEn = str(categoryParent.en_name);
    const parentPlain = str(categoryParent.name);
    const parentI18n = str(categoryParent.i18n_name);
    const categoryParentName = parentEn ?? parentPlain ?? parentI18n;
    const recruit = obj(j("recruit_type"));
    const recruitEn = str(recruit.en_name);
    const recruitPlain = str(recruit.name);
    const recruitI18n = str(recruit.i18n_name);
    const recruitName = recruitEn ?? recruitPlain ?? recruitI18n;
    const employmentTypeCode = str(recruit.id);
    const subject = obj(j("job_subject"));
    const subjectEn = str(subject.en_name);
    const subjectPlain = str(subject.name);
    const subjectI18n = str(subject.i18n_name);
    const subjectName = subjectEn ?? subjectPlain ?? subjectI18n;
    const place = placeOf(j("city_info"));
    const info = obj(j("job_post_info"));
    const minSalary = num(info.min_salary);
    const maxSalary = num(info.max_salary);
    const currency = str(info.currency);
    const compensation: Money[] =
      minSalary === undefined && maxSalary === undefined
        ? []
        : [
            {
              ...(minSalary !== undefined ? { min: minSalary } : {}),
              ...(maxSalary !== undefined ? { max: maxSalary } : {}),
              ...(currency ? { currency } : {}),
              interval: "unknown",
              component: "unknown",
            },
          ];
    const extras = definedOnly({
      departmentParent: categoryParentName,
      jobSubject: subjectName,
      employmentTypeCode,
      requiredDegree: scalar(info.required_degree),
      experience: scalar(info.experience),
      sequence: scalar(info.sequence),
      minLevel: scalar(info.min_level),
      maxLevel: scalar(info.max_level),
      expiryTime: scalar(info.expiry_time),
      highlights: labelList(info.highlight_list),
      jobPostValues: objectValueList(info.job_post_object_value_list),
      vacancies: scalar(j("vacancies")),
      tags: labelList(j("tag_list")),
      processType: scalar(j("process_type")),
      channelOnlineStatus: scalar(j("channel_online_status")),
      departmentInfo: departmentInfo(j("department_info")),
    });
    return {
      postingId,
      title: str(j("title")) ?? "",
      url: `${PAGE_URL}${encodeURIComponent(postingId)}`,
      applyUrl: `${APPLY_URL}${encodeURIComponent(postingId)}/apply`,
      description: describe(j("description"), j("requirement")),
      locations: place.text
        ? locations([
            {
              text: place.text,
              hints: { city: place.city, region: place.region, country: place.country },
            },
          ])
        : [],
      department: categoryName,
      employmentType: recruitName,
      requisitionId: str(j("code")),
      compensation,
      experience: [],
      extras,
    };
  },
};
