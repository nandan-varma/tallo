import { isoToMs } from "@tallo/catalog";
import type { Json, Money, PayInterval, Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { arr, id, isObject, obj, str } from "@tallo/contracts";
import { describe, locations, lookup, requireKey, SchemaError } from "../kit.ts";

const INTERVALS: Record<string, PayInterval> = {
  year: "year",
  month: "month",
  week: "week",
  day: "day",
  hour: "hour",
};

/** "2026-10-09 13:26:19 UTC" -> ISO 8601. */
function isoOf(value: unknown): string | undefined {
  const text = str(value);
  const m = text?.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/);
  if (!m) return undefined;
  const iso = `${m[1]}T${m[2]}.000Z`;
  return isoToMs(iso) === undefined ? undefined : iso;
}

/** Amounts arrive as strings ("110000.00"). */
function amount(value: unknown): number | undefined {
  const text = str(value);
  if (text === undefined || text.trim() === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

/** A mode only when the source flags exactly one; remote+hybrid together is left to the reader. */
function workModeOf(flags: {
  remote: unknown;
  hybrid: unknown;
  onSite: unknown;
}): WorkMode | undefined {
  const set: WorkMode[] = [];
  if (flags.remote === true) set.push("remote");
  if (flags.hybrid === true) set.push("hybrid");
  if (flags.onSite === true) set.push("onsite");
  return set.length === 1 ? set[0] : undefined;
}

const HOST_SUFFIX = "recruitee.com";
export const requestHosts = (source: SourceConfig): string[] => [`${source.key}.${HOST_SUFFIX}`];

export const recruitee: Platform = {
  id: "recruitee",
  version: 3,
  hosts: ["*.recruitee.com"],
  validate: (source) => requireKey(source, /^[A-Za-z0-9][A-Za-z0-9-]*$/),

  async *list(source, ctx) {
    // One request per board: the public offers feed carries the full description.
    const { data } = await ctx.http.getJson(`https://${requestHosts(source)[0]}/api/offers/`);
    const offers = obj(data).offers;
    if (!Array.isArray(offers) || !offers.every(isObject))
      throw new SchemaError("Expected {offers: [...]} from Recruitee");
    for (const offer of offers) yield { id: id(offer.id) ?? "", listing: offer };
    // An unknown board answers 404 (a failed run), so a 200 with no offers is a real empty board.
    return { complete: true, emptyIsAuthoritative: true };
  },

  // `position` is the display order and moves when other postings change.
  fingerprint(listing) {
    const { position: _position, ...rest } = obj(listing);
    return rest;
  },

  map({ id: postingId, listing }) {
    const get = lookup(listing);
    const salary = obj(get("salary"));
    const min = amount(salary.min);
    const max = amount(salary.max);
    const currency = str(salary.currency);
    const salaryPeriod = salary.period;
    const interval = INTERVALS[str(salaryPeriod) ?? ""] ?? "unknown";
    const compensation: Money[] =
      min !== undefined || max !== undefined
        ? [{ min, max, currency, interval, component: "base" }]
        : [];
    const remote = get("remote") === true;
    const structuredLocationDetails: Json[] = [];
    // Some offers list a place with only state and country; the offer-level fields name the city then.
    const structured = arr(get("locations"));
    const structuredPlaces = structured.map((l) => {
      const loc = obj(l);
      const name = str(loc.name);
      const city = str(loc.city);
      const state = str(loc.state);
      const country = str(loc.country);
      const countryCode = str(loc.country_code);
      const stateCode = str(loc.state_code);
      const postalCode = str(loc.postal_code);
      const street = str(loc.street);
      const label = name ?? city;
      const text = name ?? city ?? state ?? country;
      if (stateCode || postalCode || street) {
        structuredLocationDetails.push({
          ...(text ? { location: text } : {}),
          ...(stateCode ? { regionCode: stateCode } : {}),
          ...(street ? { streetAddress: street } : {}),
          ...(postalCode ? { postalCode } : {}),
        });
      }
      return {
        label,
        place: {
          text: label,
          hints: {
            city,
            region: state,
            country,
            countryCode,
            ...(remote ? { remote: true } : {}),
          },
        },
      };
    });
    // Read the offer-level place fields even when the structured places win.
    const fallback = {
      location: str(get("location")),
      city: str(get("city")),
      region: str(get("state_name")),
      country: str(get("country")),
      countryCode: str(get("country_code")),
      stateCode: str(get("state_code")),
      postalCode: str(get("postal_code")),
    };
    const useStructured =
      structuredPlaces.length > 0 && structuredPlaces.every((p) => p.label !== undefined);
    const locationDetails: Json[] = useStructured ? structuredLocationDetails : [];
    if (!useStructured && (fallback.stateCode || fallback.postalCode)) {
      locationDetails.push({
        ...(fallback.location ? { location: fallback.location } : {}),
        ...(fallback.stateCode ? { regionCode: fallback.stateCode } : {}),
        ...(fallback.postalCode ? { postalCode: fallback.postalCode } : {}),
      });
    }
    const places = useStructured
      ? structuredPlaces.map((p) => p.place)
      : [
          {
            text: fallback.location,
            hints: {
              city: fallback.city,
              region: fallback.region,
              country: fallback.country,
              countryCode: fallback.countryCode,
              ...(remote ? { remote: true } : {}),
            },
          },
        ];
    const extras: Record<string, Json> = {};
    for (const key of [
      "experience_code",
      "education_code",
      "category_code",
      "min_hours_per_week",
      "max_hours_per_week",
      "min_hours",
      "max_hours",
      "slug",
    ]) {
      const value = get(key);
      if (value !== undefined) extras[key] = value;
    }
    const companyName = str(get("company_name"));
    if (companyName) extras.companyName = companyName;
    const created = isoOf(get("created_at"));
    const published = isoOf(get("published_at"));
    if (created) extras.createdAt = created;
    if (locationDetails.length) extras.locationDetails = locationDetails;
    const tags = arr(get("tags"));
    if (tags.length) extras.tags = tags;
    return {
      postingId,
      title: str(get("title")) ?? "",
      url: str(get("careers_url")),
      applyUrl: str(get("careers_apply_url")),
      description: describe(get("description"), get("requirements")),
      locations: locations(places),
      workMode: workModeOf({
        remote: get("remote"),
        hybrid: get("hybrid"),
        onSite: get("on_site"),
      }),
      department: str(get("department")),
      employmentType: str(get("employment_type_code")),
      postedAt: published ?? created,
      updatedAt: isoOf(get("updated_at")),
      expiresAt: isoOf(get("close_at")),
      compensation,
      experience: [],
      extras,
    };
  },
};

/** Source fields intentionally ignored: application form config, marketing/teaser and share metadata, localized duplicates and internal ids. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.guid",
  "listing.position",
  "listing.status",
  "listing.highlight",
  "listing.mailbox_email",
  "listing.options_*",
  "listing.locations_question*",
  "listing.location_question_visible",
  "listing.open_questions*",
  "listing.translations*",
  "listing.cover_image*",
  "listing.sharing_description",
  "listing.sharing_title",
  "listing.sharing_image",
  "listing.locations[].id",
  "listing.locations[].translations*",
  "listing.locations[].note",
];
