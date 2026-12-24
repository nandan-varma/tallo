import type { Money, PayInterval, Platform } from "@tallo/contracts";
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
  version: 3,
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
    const listingPlace = str(obj(obj(listing).workLocation).label);
    const places = detailPlaces.length > 0 ? detailPlaces : listingPlace ? [listingPlace] : [];
    // The API has no dedicated structured work-mode field; place labels stay location text.
    const compensation: Money[] = arr(j("payRangeDetails")).flatMap((band) => {
      const b = obj(band);
      const min = num(b.rangeStart);
      const max = num(b.rangeEnd);
      if (min === undefined && max === undefined) return [];
      return [
        {
          min,
          max,
          currency: str(b.currency),
          interval: INTERVALS[str(b.frequency)?.toUpperCase() ?? ""] ?? "unknown",
          component: "base" as const,
          region: str(b.location),
        },
      ];
    });
    const employment = obj(j("employmentType"));
    const department = obj(j("department"));
    const tree = arr(department.department_tree).flatMap((d) => str(d) ?? []);
    return {
      postingId,
      title: str(j("name")) ?? "",
      url: str(j("url")),
      description: describe(description.role, description.company),
      locations: locations(places.map((text) => ({ text }))),
      department: str(department.name) ?? str(obj(obj(listing).department).label),
      employmentType: str(employment.id) ?? str(employment.label),
      postedAt: str(j("createdOn")),
      compensation,
      experience: [],
      extras: {
        ...(tree.length > 1 ? { departmentTree: tree } : {}),
      },
    };
  },
};
