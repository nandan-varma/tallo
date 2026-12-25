import type { Json, Platform, WorkMode } from "@tallo/contracts";
import { arr, id, obj, str } from "@tallo/contracts";
import { COMMON_WORK_MODES, describe, locations, requireKey, rows, workModeOf } from "../kit.ts";

/** Gem's `location_type` values, exactly as the board states them. */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
};

export const gem: Platform = {
  id: "gem",
  version: 3,
  hosts: ["api.gem.com"],
  // Board names are the company's own vanity path; one (`-joinforage`) starts with a hyphen.
  validate: (source) => requireKey(source, /^[\w.-]+$/),

  /** One request returns every posting with its full description. */
  async *list(source, ctx) {
    const { data } = await ctx.http.getJson(
      `https://api.gem.com/job_board/v0/${source.key}/job_posts/`,
    );
    for (const job of rows(data, "job_posts")) yield { id: id(job.id) ?? "", listing: job };
    // An unknown board answers 404 (an error), so an empty answer means no openings.
    return { complete: true, emptyIsAuthoritative: true };
  },

  map({ id: postingId, listing }) {
    const j = obj(listing);
    const departments = arr(j.departments).flatMap((d) => str(obj(d).name) ?? []);
    const offices = arr(j.offices).flatMap((o) => str(obj(o).name) ?? []);
    const content = describe(j.content);
    const contentPlain = str(j.content_plain);
    const createdAt = str(j.created_at);
    const locationType = str(j.location_type);
    const extras: Record<string, Json> = {};
    if (departments.length > 1) extras.departments = departments;
    if (locationType) extras.locationType = locationType;
    if (createdAt) extras.createdAt = createdAt;
    if (offices.length) extras.offices = offices;
    return {
      postingId,
      title: str(j.title) ?? "",
      url: str(j.absolute_url),
      description: content || contentPlain || "",
      locations: locations([
        { text: obj(j.location).name },
        ...arr(j.offices).map((o) => ({ text: obj(obj(o).location).name })),
      ]),
      workMode: workModeOf(j.location_type, WORK_MODES),
      department: departments[0],
      employmentType: str(j.employment_type),
      requisitionId: str(j.requisition_id),
      postedAt: str(j.first_published_at),
      updatedAt: str(j.updated_at),
      compensation: [],
      experience: [],
      extras,
    };
  },
};

/** Source fields intentionally ignored: internal/numeric ids and hierarchy ids. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.internal_job_id",
  "listing.departments[].id",
  "listing.departments[].parent_id",
  "listing.departments[].child_ids*",
  "listing.offices[].id",
  "listing.offices[].parent_id",
  "listing.offices[].parent_office_external_id",
  "listing.offices[].child_ids*",
  "listing.offices[].child_office_external_ids*",
];
