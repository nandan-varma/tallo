import type { Json, JsonObject, Money, PayInterval, Platform } from "@tallo/contracts";
import { arr, id, num, obj, str } from "@tallo/contracts";
import {
  describe,
  locations,
  lookup,
  PostingGone,
  requireKey,
  rows,
  SchemaError,
  strings,
} from "../kit.ts";

const API = "https://api.rippling.com/platform/api/ats/v1";

const INTERVALS: Record<string, PayInterval> = {
  YEAR: "year",
  MONTH: "month",
  WEEK: "week",
  DAY: "day",
  HOUR: "hour",
};

export const rippling: Platform = {
  id: "rippling",
  version: 4,
  hosts: ["api.rippling.com"],
  validate: (source) => requireKey(source),

  /**
   * The public board endpoint returns one array with every row. A posting open in several places repeats
   * its uuid once per place; yield it once (the detail endpoint lists every place).
   */
  async *list(source, ctx) {
    const { data } = await ctx.http.getJson(`${API}/board/${source.key}/jobs`);
    const seen = new Set<string>();
    for (const job of rows(data, "jobs")) {
      const jobId = id(job.uuid);
      if (!jobId) throw new SchemaError("Rippling posting without uuid");
      if (seen.has(jobId)) continue;
      seen.add(jobId);
      yield { id: jobId, listing: job };
    }
    // An unknown board answers 404 (an error), so an empty answer means no openings.
    return { complete: true, emptyIsAuthoritative: true };
  },

  /** The listing row is thin; the posting endpoint has the description, pay bands, dates and all places. */
  async detail(source, posting, ctx) {
    try {
      return (
        await ctx.http.getJson(`${API}/board/${source.key}/jobs/${encodeURIComponent(posting.id)}`)
      ).data;
    } catch (error) {
      // A posting withdrawn after the listing was read answers 404.
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`Rippling posting ${posting.id} is gone (404)`);
      throw error;
    }
  },

  map({ id: postingId, listing, detail }) {
    const j = lookup(detail, listing);
    const description = obj(j("description"));
    const detailPlaces = strings(j("workLocations"));
    const listingLocation = obj(obj(listing).workLocation);
    const listingPlace = str(listingLocation.label);
    const listingDepartment = obj(obj(listing).department);
    const listingDepartmentLabel = str(listingDepartment.label);
    const places = detailPlaces.length > 0 ? detailPlaces : listingPlace ? [listingPlace] : [];
    // The API has no dedicated structured work-mode field; place labels stay location text.
    const payRangeDetails: Json[] = [];
    const compensation: Money[] = arr(j("payRangeDetails")).flatMap((band) => {
      const b = obj(band);
      const region = str(b.location);
      const currency = str(b.currency);
      const frequency = str(b.frequency);
      const min = num(b.rangeStart);
      const max = num(b.rangeEnd);
      const isRemote = typeof b.isRemote === "boolean" ? b.isRemote : undefined;
      if (region || isRemote !== undefined) {
        payRangeDetails.push({
          ...(region ? { location: region } : {}),
          ...(isRemote !== undefined ? { isRemote } : {}),
        });
      }
      if (min === undefined && max === undefined) return [];
      return [
        {
          min,
          max,
          currency,
          interval: INTERVALS[frequency?.toUpperCase() ?? ""] ?? "unknown",
          component: "base" as const,
          region,
        },
      ];
    });
    const employment = obj(j("employmentType"));
    const employmentId = str(employment.id);
    const employmentLabel = str(employment.label);
    const department = obj(j("department"));
    const departmentName = str(department.name);
    const baseDepartment = str(department.base_department);
    const companyName = str(j("companyName"));
    const tree = arr(department.department_tree).flatMap((d) => str(d) ?? []);
    const extras: JsonObject = {
      ...(tree.length > 1 ? { departmentTree: tree } : {}),
      ...(companyName ? { companyName } : {}),
      ...(employmentLabel ? { employmentTypeLabel: employmentLabel } : {}),
      ...(baseDepartment && baseDepartment !== departmentName ? { baseDepartment } : {}),
      ...(payRangeDetails.length ? { payRangeDetails } : {}),
    };
    return {
      postingId,
      title: str(j("name")) ?? "",
      url: str(j("url")),
      description: describe(description.role, description.company),
      locations: locations(places.map((text) => ({ text }))),
      department: departmentName ?? listingDepartmentLabel,
      employmentType: employmentId ?? employmentLabel,
      postedAt: str(j("createdOn")),
      compensation,
      experience: [],
      extras,
    };
  },
};

/** Source fields intentionally ignored: application form questions, board branding/config, visibility flags and internal ids. */
export const IGNORED_FIELDS = [
  "listing.uuid",
  "listing.department.id",
  "listing.workLocation.id",
  "detail.uuid",
  "detail.activeJobApplication*",
  "detail.applicationConfirmationTemplate",
  "detail.board*",
  "detail.eeocQuestionnaireEnabled",
  "detail.eeocQuestionnaireEnabledForJobPost",
  "detail.hasAIEvaluationsEnabled",
  "detail.unlistedFromSearch",
  "detail.jsonLd*",
  "detail.department.id",
];
