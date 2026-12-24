import type { JsonObject, Platform, RawPosting } from "@tallo/contracts";
import { isObject, num, obj, str } from "@tallo/contracts";
import { describe, locations, lookup, SchemaError } from "../kit.ts";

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
    const name = str(item.en_name) ?? str(item.name);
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

export const tiktok: Platform = {
  id: "tiktok",
  version: 1,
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
    const recruit = obj(j("recruit_type"));
    const place = placeOf(j("city_info"));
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
      department: str(category.en_name),
      employmentType: str(recruit.en_name),
      requisitionId: str(j("code")),
      compensation: [],
      experience: [],
      extras: {},
    };
  },
};
