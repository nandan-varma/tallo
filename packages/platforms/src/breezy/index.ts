import type {
  Json,
  JsonObject,
  Money,
  PayInterval,
  Platform,
  SourceConfig,
  WorkMode,
} from "@tallo/contracts";
import { arr, id, num, obj, str } from "@tallo/contracts";
import { parse } from "node-html-parser";
import {
  COMMON_WORK_MODES,
  describe,
  jobPostingLd,
  locations,
  lookup,
  PostingGone,
  requireKey,
  rows,
  SchemaError,
  workModeOf,
} from "../kit.ts";

const INTERVALS: Record<string, PayInterval> = {
  YEAR: "year",
  MONTH: "month",
  WEEK: "week",
  DAY: "day",
  HOUR: "hour",
};

/** Breezy's `remote_details.value` values. */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
};

const HOST_SUFFIX = "breezy.hr";
export const requestHosts = (source: SourceConfig): string[] => [`${source.key}.${HOST_SUFFIX}`];
const host = (key: string) => `https://${key}.${HOST_SUFFIX}`;

/** The schema.org JobPosting a Breezy job page publishes for search engines (not every portal does). */
function jobPostingOf(html: string): Json {
  return jobPostingLd(parse(html)) ?? null;
}

export const breezy: Platform = {
  id: "breezy",
  version: 4,
  hosts: ["*.breezy.hr"],
  validate: (source) => requireKey(source, /^[a-z0-9][a-z0-9-]*$/),

  async *list(source, ctx) {
    // `verbose` adds each posting's description to the feed: one request for the whole board.
    const { data } = await ctx.http.getJson(`${host(source.key)}/json?verbose=true`);
    for (const job of rows(data, "positions")) yield { id: id(job.id) ?? "", listing: job };
    // An unknown portal answers 404 (an error), so an empty answer means no openings.
    return { complete: true, emptyIsAuthoritative: true };
  },

  /**
   * Only the job page's JSON-LD states pay as numbers (the feed has a display string), so the page is
   * fetched only for a posting whose feed row states a salary.
   */
  async detail(source, posting, ctx): Promise<JsonObject> {
    const listing = obj(posting.listing);
    if (!str(listing.salary)) return {};
    const slug = str(listing.friendly_id);
    if (!slug) throw new SchemaError("Breezy position without friendly_id");
    try {
      const html = (await ctx.http.getText(`${host(source.key)}/p/${encodeURIComponent(slug)}`))
        .data;
      return { jobPosting: jobPostingOf(html) };
    } catch (error) {
      // A posting closed after the feed was read answers 404 on its job page (checked live: a missing
      // /p/<slug> on a live portal answered 404).
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`Breezy posting ${posting.id} is gone (404)`);
      throw error;
    }
  },

  map({ id: postingId, listing, detail }) {
    const l = obj(listing);
    const page = lookup(detail);
    const posting = obj(page("jobPosting"));
    const company = obj(l.company);
    const type = obj(l.type);
    const parsePlace = (value: Json | undefined) => {
      const loc = obj(value);
      const country = obj(loc.country);
      const state = obj(loc.state);
      const remoteDetails = obj(loc.remote_details);
      const city = str(loc.city);
      const region = str(state.name);
      const regionCode = str(state.id);
      const countryName = str(country.name);
      const countryCode = str(country.id);
      const name = str(loc.name);
      const isRemote = loc.is_remote === true;
      const remoteType = str(remoteDetails.value);
      const remoteDetailsLabel = str(remoteDetails.label);
      const address = obj(loc.streetAddress);
      const street = str(address.location);
      const latitude = num(address.lat);
      const longitude = num(address.lng);
      let postalCode: string | undefined;
      for (const entry of arr(address.components)) {
        const component = obj(entry);
        const types = arr(component.types).map((t) => str(t));
        const shortName = str(component.short_name);
        const longName = str(component.long_name);
        if (types.includes("postal_code") && (shortName ?? longName))
          postalCode = shortName ?? longName;
      }
      return {
        text: name,
        hints: {
          city,
          region,
          country: countryName,
          countryCode,
          remote: isRemote || undefined,
        },
        regionCode,
        street,
        latitude,
        longitude,
        postalCode,
        remoteType,
        remoteDetailsLabel,
        isRemote,
        countryName,
        countryCode,
      };
    };
    const structuredPlaces = arr(l.locations).map(parsePlace);
    const primaryPlace = parsePlace(l.location);
    // Read all detail fields explicitly so verify can see them; only salary postings fetch the page.
    const postingTitle = str(posting.title);
    const postingDescription = posting.description;
    const postingEmploymentType = str(posting.employmentType);
    const datePosted = str(posting.datePosted);
    const jobLocationType = str(posting.jobLocationType);
    const hiring = obj(posting.hiringOrganization);
    const hiringName = str(hiring.name);
    const req = posting.applicantLocationRequirements;
    const applicantRequirements = (Array.isArray(req) ? arr(req) : req ? [req] : [])
      .map((entry) => str(obj(entry).name))
      .filter((entry): entry is string => entry !== undefined);
    const salary = obj(posting.baseSalary);
    const amount = obj(salary.value);
    const min = num(amount.minValue);
    const max = num(amount.maxValue);
    const salaryText = str(l.salary);
    const compensation: Money[] =
      min !== undefined || max !== undefined
        ? [
            {
              min,
              max,
              currency: str(salary.currency),
              interval: INTERVALS[str(amount.unitText)?.toUpperCase() ?? ""] ?? "unknown",
              component: "base",
              text: salaryText,
            },
          ]
        : [];
    const places = structuredPlaces.length ? structuredPlaces : [primaryPlace];
    const locationDetails = places.flatMap((p) => {
      if (!p.regionCode && !p.street && !p.postalCode && p.latitude === undefined) return [];
      return [
        {
          ...(p.text ? { location: p.text } : {}),
          ...(p.regionCode ? { regionCode: p.regionCode } : {}),
          ...(p.street ? { streetAddress: p.street } : {}),
          ...(p.postalCode ? { postalCode: p.postalCode } : {}),
          ...(p.latitude !== undefined ? { latitude: p.latitude } : {}),
          ...(p.longitude !== undefined ? { longitude: p.longitude } : {}),
        },
      ];
    });
    const remoteType = primaryPlace.remoteType;
    const remoteDetailsLabel = primaryPlace.remoteDetailsLabel;
    const companyName = str(company.name) ?? hiringName;
    const employmentType = str(type.name);
    const description = listingDescription(l.description, postingDescription);
    const extras: JsonObject = {
      ...(postingEmploymentType ? { schemaEmploymentType: postingEmploymentType } : {}),
      ...(str(type.id) ? { employmentTypeCode: str(type.id) } : {}),
      ...(remoteType ? { remoteType } : {}),
      ...(remoteDetailsLabel ? { remoteDetails: remoteDetailsLabel } : {}),
      ...(companyName ? { companyName } : {}),
      ...(!compensation.length && salaryText ? { salaryText } : {}),
      ...(locationDetails.length ? { locationDetails } : {}),
      ...(jobLocationType ? { jobLocationType } : {}),
      ...(applicantRequirements.length
        ? { applicantLocationRequirements: applicantRequirements }
        : {}),
      ...(datePosted ? { datePosted } : {}),
    };
    const remoteMode = workModeOf(remoteType, WORK_MODES);
    return {
      postingId,
      title: str(l.name) ?? postingTitle ?? "",
      url: str(l.url),
      description,
      locations: locations(places.map((p) => ({ text: p.text, hints: p.hints }))),
      workMode:
        remoteMode ??
        (primaryPlace.isRemote || jobLocationType === "TELECOMMUTE" ? "remote" : undefined),
      department: str(l.department),
      employmentType: employmentType ?? str(type.id),
      postedAt: str(l.published_date) ?? datePosted,
      expiresAt: str(posting.validThrough),
      compensation,
      experience: [],
      extras,
    };
  },
};

function listingDescription(feed: unknown, page: unknown): string {
  return describe(feed ?? page);
}

/** Source fields intentionally ignored: board branding/config, internal ids, and JSON-LD duplicates of the feed. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.friendly_id",
  "listing.location.id",
  "listing.location.primary",
  "listing.locations[].id",
  "listing.locations[].primary",
  "listing.company.logo_url",
  "listing.company.friendly_id",
  "listing.company.isMultipleLocationsEnabled",
  "detail.jobPosting.@context",
  "detail.jobPosting.@type",
  "detail.jobPosting.url",
  "detail.jobPosting.jobLocation*",
  "detail.jobPosting.baseSalary.@type",
  "detail.jobPosting.baseSalary.value.@type",
  "detail.jobPosting.hiringOrganization.@type",
  "detail.jobPosting.hiringOrganization.logo",
  "detail.jobPosting.hiringOrganization.sameAs",
  "detail.jobPosting.applicantLocationRequirements[].@type",
];
