import type { Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { id, num, obj, str } from "@tallo/contracts";
import { describe, locations, lookup, PostingGone, requireKey, rows, SchemaError } from "../kit.ts";

const HOST_SUFFIX = "bamboohr.com";
export const requestHosts = (source: SourceConfig): string[] => [`${source.key}.${HOST_SUFFIX}`];
const base = (key: string) => `https://${key}.${HOST_SUFFIX}/careers`;

/**
 * `locationType` codes as the careers page states them: `1` is shown as "(Remote)" and `2` as "(Hybrid)" after the
 * place (checked live on several tenants, 2026-12-24). `0` shows nothing, so it states no work mode.
 */
export const LOCATION_TYPES: Readonly<Record<string, WorkMode>> = { "1": "remote", "2": "hybrid" };

/** The tenant is a subdomain, so the key may not contain dots or underscores. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

export const bamboohr: Platform = {
  id: "bamboohr",
  version: 4,
  hosts: ["*.bamboohr.com"],
  validate: (source) => requireKey(source, KEY),

  async *list(source, ctx) {
    const { data } = await ctx.http.getJson(`${base(source.key)}/list`);
    const body = obj(data);
    const result = rows(body.result, "result");
    const total = num(obj(body.meta).totalCount);
    if (total === undefined) throw new SchemaError("Missing meta.totalCount");
    for (const job of result) yield { id: id(job.id) ?? "", listing: job };
    // The list is a single unpaged answer; a count that disagrees means we did not see all of it.
    // An existing tenant with no openings answers 200 with an empty result; unknown tenants redirect.
    return { complete: total === result.length, emptyIsAuthoritative: true };
  },

  /** The list has no description; it only exists on the per-posting endpoint. */
  async detail(source, posting, ctx) {
    try {
      const { data } = await ctx.http.getJson(
        `${base(source.key)}/${encodeURIComponent(posting.id)}/detail`,
      );
      const opening = obj(obj(obj(data).result).jobOpening);
      if (!str(opening.jobOpeningName)) throw new SchemaError("Missing result.jobOpening");
      return obj(data).result ?? null;
    } catch (error) {
      // A posting closed after the list was read answers 404 "not_found" / "the id you provided doesn't exist"
      // (checked live).
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`BambooHR posting ${posting.id} is gone (404)`);
      throw error;
    }
  },

  map({ id: postingId, listing, detail }) {
    const opening = obj(obj(detail).jobOpening);
    const fromDetail = lookup(opening);
    const fromListing = lookup(listing);
    // Read both layers explicitly: detail wins, the list row is the fallback.
    const j = (key: string) => {
      const detailValue = fromDetail(key);
      const listingValue = fromListing(key);
      return detailValue ?? listingValue;
    };
    const loc = obj(j("location"));
    const ats = obj(j("atsLocation"));
    const locCity = str(loc.city);
    const atsCity = str(ats.city);
    const locRegion = str(loc.state);
    const atsRegion = str(ats.state);
    const atsProvince = str(ats.province);
    const locCountry = str(loc.addressCountry);
    const atsCountry = str(ats.country);
    const city = locCity ?? atsCity;
    const region = locRegion ?? atsRegion ?? atsProvince;
    const country = locCountry ?? atsCountry;
    const place = [city, region, country].filter(Boolean).join(", ");
    const locationType = str(j("locationType"));
    const stated =
      locationType !== undefined && Object.hasOwn(LOCATION_TYPES, locationType)
        ? LOCATION_TYPES[locationType]
        : undefined;
    const isRemote = j("isRemote") === true;
    const workMode = stated ?? (isRemote ? "remote" : undefined);
    const remote = workMode === "remote";
    return {
      postingId,
      title: str(j("jobOpeningName")) ?? "",
      url: str(j("jobOpeningShareUrl")),
      description: describe(j("description")),
      locations: locations(
        place
          ? [
              {
                text: place,
                hints: {
                  city,
                  region,
                  country,
                  remote: remote || undefined,
                },
              },
            ]
          : [],
      ),
      workMode,
      department: str(j("departmentLabel")),
      employmentType: str(j("employmentStatusLabel")),
      postedAt: str(j("datePosted")),
      compensation: [],
      experience: [],
      extras: {
        ...(str(j("employmentType")) ? { employmentTypeCode: str(j("employmentType")) } : {}),
        ...(str(j("locationType")) ? { locationType: str(j("locationType")) } : {}),
        // Free text ("$130,000"): stated, but with no currency or interval, so not typed pay.
        ...(str(j("compensation")) ? { compensationText: str(j("compensation")) } : {}),
        // A level label ("Experienced"), not a number of years, so not typed experience.
        ...(str(j("minimumExperience")) ? { experienceLevel: str(j("minimumExperience")) } : {}),
        ...(str(j("jobOpeningStatus")) ? { status: str(j("jobOpeningStatus")) } : {}),
        ...(str(loc.postalCode) ? { postalCode: str(loc.postalCode) } : {}),
      },
    };
  },
};

/** Source fields intentionally ignored: application form config, internal ids and promotion flags. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.departmentId",
  // The list row mirrors fields mapped from detail.jobOpening; lookup falls back to them when detail is absent.
  "listing.location*",
  "listing.atsLocation*",
  "detail.formFields.*",
  "detail.jobOpening.jobCategoryId",
  "detail.jobOpening.departmentId",
  "detail.jobOpening.atsLocation.countryId",
  "detail.jobOpening.seekPromoted",
  "detail.jobOpening.aiProcessingDisclosureEnabled",
];
