import type { Json, JsonObject, Platform, RawPosting, SourceConfig } from "@tallo/contracts";
import { arr, obj, str } from "@tallo/contracts";
import { parse } from "node-html-parser";
import {
  applicantRegions,
  definedOnly,
  describe,
  htmlFragments,
  jobPostingLd,
  jsonLdMoney,
  locations,
  lookup,
  PostingGone,
  SchemaError,
  stated,
  strings,
} from "../kit.ts";

/**
 * Phenom career sites. Today one site: UPS (`www.jobs-ups.com`; key = host). robots.txt of the site disallows
 * only apply, cart, chatbot and `px-widgets` paths, so the page's own search call is read: `POST /widgets`
 * (`ddoKey: "refineSearch"`, the call `/us/en/search-results` makes itself) returns the whole board in pages of
 * 100 with `totalHits`, and each job page (`/<path>/job/<jobId>`, not disallowed) carries a schema.org
 * `JobPosting` JSON-LD with the description.
 *
 * The job page also embeds the whole requisition record (`phApp.ddo.jobDetail`). It holds internal HR fields that
 * name people (the employee being replaced, the requisition justification, the supervisory org), and nothing
 * personal is stored, so the collector reads only the public JSON-LD of the page and never that record.
 *
 * The listing carries the structured facts (pay text, category, apply link, locations, posted date); the
 * description is the only reason to fetch a page. `params.path` (default `us/en`) is the site's locale path and
 * `params.lang` (default `en_us`) the widget locale; the US English site holds the whole US board.
 */
const HOSTS = [
  "www.jobs-ups.com",
  "careers.rtx.com",
  "careers.usbank.com",
  "careers.honda.com",
  "careers.united.com",
  "jobs.bechtel.com",
  "www.yelp.careers",
];
const PAGE = 100;
/** The widget answers nothing past this offset, so a board larger than this cannot be listed whole. */
const MAX_OFFSET = 10_000;
const PATH = /^[a-z]{2,6}\/[a-z]{2}$/;
const LANG = /^[a-z]{2}_[a-z]{2}$/;

const pathOf = (source: SourceConfig) =>
  typeof source.params.path === "string" ? source.params.path : "us/en";
const langOf = (source: SourceConfig) =>
  typeof source.params.lang === "string" ? source.params.lang : "en_us";

/** The request body the site's own search page sends (everything but paging is its fixed default). */
const searchBody = (source: SourceConfig, from: number): Json => ({
  lang: langOf(source),
  country: pathOf(source).split("/")[0] ?? "us",
  deviceType: "desktop",
  pageName: "search-results",
  ddoKey: "refineSearch",
  pageId: "page4",
  siteType: "external",
  sortBy: "",
  subsearch: "",
  keywords: "",
  global: true,
  jobs: true,
  counts: true,
  all_fields: ["category"],
  clearAll: false,
  jdsource: "facets",
  isSliderEnable: false,
  selected_fields: {},
  locationData: {},
  from,
  size: PAGE,
});

/** The page's JobPosting JSON-LD (the only part of the page the collector keeps). */
function parseJobPage(html: string): JsonObject {
  const ld = jobPostingLd(parse(html));
  if (!ld) throw new SchemaError("Phenom job page without JobPosting JSON-LD");
  return { jsonLd: ld };
}

export const requestHosts = (source: SourceConfig): string[] => [source.key];

export const phenom: Platform = {
  id: "phenom",
  version: 2,
  hosts: HOSTS,
  validate(source) {
    if (!HOSTS.includes(source.key))
      throw new Error(`Phenom source key must be one of ${HOSTS.join(", ")}: ${source.key}`);
    if (!PATH.test(pathOf(source)))
      throw new Error(`Phenom params.path must look like us/en: ${pathOf(source)}`);
    if (!LANG.test(langOf(source)))
      throw new Error(`Phenom params.lang must look like en_us: ${langOf(source)}`);
  },

  async *list(source, ctx) {
    const seen = new Set<string>();
    let total = 0;
    for (let from = 0; ; from += PAGE) {
      if (from >= MAX_OFFSET) return { complete: false, emptyIsAuthoritative: false };
      const response = obj(
        obj(
          (await ctx.http.postJson(`https://${source.key}/widgets`, searchBody(source, from))).data,
        ).refineSearch,
      );
      const data = obj(response.data);
      if (
        response.status !== 200 ||
        !Array.isArray(data.jobs) ||
        typeof response.totalHits !== "number"
      )
        throw new SchemaError("Phenom widget answered an unexpected shape");
      total = response.totalHits;
      for (const row of data.jobs) {
        const id = str(obj(row).jobId);
        if (!id) throw new SchemaError("Phenom listing row without jobId");
        if (seen.has(id)) continue;
        seen.add(id);
        yield { id, listing: row } satisfies RawPosting;
        if (seen.size >= ctx.maxPostings) {
          ctx.record({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
          return { complete: false, emptyIsAuthoritative: false };
        }
      }
      if (data.jobs.length === 0 || from + data.jobs.length >= total) break;
    }
    // Every page up to `totalHits` was read; a shorter list means the board changed under the run.
    return { complete: seen.size >= total, emptyIsAuthoritative: false };
  },

  async detail(source, posting, ctx) {
    try {
      const url = `https://${source.key}/${pathOf(source)}/job/${encodeURIComponent(posting.id)}`;
      return parseJobPage((await ctx.http.getText(url)).data);
    } catch (error) {
      // A closed requisition answers 410 (404 for a mistyped id) while the widget may still list it briefly.
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 404 || status === 410)
        throw new PostingGone(`Phenom job ${posting.id} is gone`);
      throw error;
    }
  },

  // `ml_*` are the site's machine-derived guesses (skills, teasers) and `badge` a UI label; none is a stated fact.
  fingerprint(listing) {
    const volatile = new Set(["ml_skills", "ml_job_parser", "badge"]);
    return Object.fromEntries(Object.entries(obj(listing)).filter(([key]) => !volatile.has(key)));
  },

  map({ id: postingId, listing, detail }, source) {
    const row = lookup(listing);
    const ld = lookup(lookup(detail)("jsonLd"));
    const places = strings(row("multi_location"));
    const single = places.length <= 1;
    const city = stated(row("city"));
    const region = stated(row("state"));
    const country = stated(row("country"));
    const types = arr(ld("employmentType"))
      .map(stated)
      .filter((t): t is string => t !== undefined);
    const rowType = stated(row("type"));
    const rowEmploymentType = stated(row("employmentType"));
    const postedDate = stated(row("postedDate"));
    const ldDatePosted = stated(ld("datePosted"));
    const rowTitle = str(row("title"));
    const ldTitle = str(ld("title"));
    const rowCategory = stated(row("category"));
    const ldCategory = stated(ld("occupationalCategory"));
    const identifier = obj(ld("identifier"));
    const identifierValue = stated(identifier.value);
    const reqId = stated(row("reqId")) ?? identifierValue;
    const organization = stated(obj(ld("hiringOrganization")).name);
    const workHours = stated(ld("workHours"));
    const directApply = ld("directApply");
    const jobLocationType = stated(ld("jobLocationType"));
    const applicantLocationRequirements = applicantRegions(ld("applicantLocationRequirements"));
    const multiCategory = strings(row("multi_category"));
    const multiCategoryArray = arr(row("multi_category_array")).flatMap(
      (entry) => stated(obj(entry).category) ?? [],
    );
    const categories = multiCategory.length ? multiCategory : multiCategoryArray;
    const industry = stated(row("industry"));
    const categoryRaw = stated(row("category_raw"));
    const dateCreated = stated(row("dateCreated"));
    const externalApply =
      typeof row("externalApply") === "boolean" ? row("externalApply") : undefined;
    const latitude = stated(row("latitude"));
    const longitude = stated(row("longitude"));
    const bonuses = stated(row("bonus"));
    const openingPayRate = stated(row("openingPayRate"));
    const locationDetails: Json[] = [];
    const jobLocationsRaw = ld("jobLocation");
    const jobLocations = Array.isArray(jobLocationsRaw)
      ? arr(jobLocationsRaw)
      : jobLocationsRaw
        ? [jobLocationsRaw]
        : [];
    for (const entry of jobLocations) {
      const place = obj(entry);
      const addr = obj(place.address);
      const locality = stated(addr.addressLocality);
      const regionName = stated(addr.addressRegion);
      const countryName = stated(addr.addressCountry);
      const postalCode = stated(addr.postalCode);
      const streetAddress = stated(addr.streetAddress);
      if (!postalCode && !streetAddress) continue;
      locationDetails.push({
        ...(locality ? { city: locality } : {}),
        ...(regionName ? { region: regionName } : {}),
        ...(countryName ? { country: countryName } : {}),
        ...(streetAddress ? { streetAddress } : {}),
        ...(postalCode ? { postalCode } : {}),
      });
    }
    const ldDescription = str(ld("description")) ?? "";
    // The JSON-LD description is HTML escaped once more (`&lt;p&gt;`); parsing it yields the real markup.
    const html = parse(ldDescription).text;
    const extraFragments = [
      ...htmlFragments(ld("qualifications")),
      ...htmlFragments(ld("responsibilities")),
      ...htmlFragments(ld("skills")),
    ];
    const compensation = jsonLdMoney(ld("baseSalary"));
    const locationHints = single ? { city, region, country } : {};
    const extras = definedOnly({
      openingPayRate,
      bonus: bonuses,
      contractType: rowEmploymentType,
      schedule: rowType,
      workHours,
      directApply,
      organization,
      categories: categories.length > 1 ? categories : undefined,
      industry,
      categoryRaw,
      dateCreated,
      externalApply,
      latitude,
      longitude,
      locationDetails: locationDetails.length ? locationDetails : undefined,
      jobLocationType,
      applicantLocationRequirements: applicantLocationRequirements.length
        ? applicantLocationRequirements
        : undefined,
    });
    return {
      postingId,
      title: rowTitle ?? ldTitle ?? "",
      url: `https://${source.key}/${pathOf(source)}/job/${encodeURIComponent(postingId)}`,
      applyUrl: stated(row("applyUrl")),
      description: describe(html, ...extraFragments),
      locations: locations(
        places.map((text) => ({
          text,
          hints: locationHints,
        })),
      ),
      workMode: jobLocationType === "TELECOMMUTE" ? "remote" : undefined,
      department: rowCategory ?? ldCategory,
      employmentType: types.length > 0 ? types.join(", ") : rowType,
      requisitionId: reqId,
      postedAt: postedDate ?? ldDatePosted,
      compensation,
      experience: [],
      extras,
    };
  },
};

/** Source fields intentionally ignored: machine-derived teasers/skills, UI/visibility flags, internal ids and duplicate location strings. */
export const IGNORED_FIELDS = [
  "listing.jobId",
  "listing.jobSeqNo",
  "listing.locale",
  "listing.siteType",
  "listing.visibilityType",
  "listing.jobVisibility*",
  "listing.isMultiLocation",
  "listing.isMultiCategory",
  "listing.descriptionTeaser",
  "listing.ml_skills*",
  "listing.ml_job_parser*",
  "listing.badge",
  "listing.address",
  "listing.cityState",
  "listing.cityStateCountry",
  "listing.location",
  "listing.multi_location_array*",
  "detail.jsonLd.@context",
  "detail.jsonLd.@type",
  "detail.jsonLd.identifier.@type",
  "detail.jsonLd.identifier.name",
  "detail.jsonLd.hiringOrganization.@type",
  "detail.jsonLd.hiringOrganization.sameAs",
  "detail.jsonLd.hiringOrganization.url",
  "detail.jsonLd.hiringOrganization.logo",
  "detail.jsonLd.jobLocation*.@type",
  "detail.jsonLd.jobLocation*.address.@type",
  "detail.jsonLd.jobLocation*.geo*",
  "detail.jsonLd.baseSalary*.@type",
  "detail.jsonLd.baseSalary*.value.@type",
];
