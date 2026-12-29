import type { Json, JsonObject, Platform, RawPosting, SourceConfig } from "@tallo/contracts";
import { arr, obj, str } from "@tallo/contracts";
import { type HTMLElement, parse } from "node-html-parser";
import {
  applicantRegions,
  definedOnly,
  describe,
  firstIso,
  htmlFragments,
  jobPostingLd,
  jsonLdMoney,
  locations,
  lookup,
  PostingGone,
  parseJsonLoosely,
  SchemaError,
  stated,
  strings,
} from "../kit.ts";

/**
 * Phenom career sites. Today one site: UPS (`www.jobs-ups.com`; key = host). robots.txt of the site disallows
 * only apply, cart, chatbot and `px-widgets` paths, so the page's own search call is read: `POST /widgets`
 * (`ddoKey: "refineSearch"`, the call `/us/en/search-results` makes itself) returns the whole board in pages of
 * up to 500 with `totalHits`, and each job page (`/<path>/job/<jobId>`, not disallowed) carries a schema.org
 * `JobPosting` JSON-LD with the description.
 *
 * The job page also embeds the whole requisition record (`phApp.ddo.jobDetail`). It holds internal HR fields that
 * name people (the employee being replaced, the requisition justification, the supervisory org), and nothing
 * personal is stored, so the collector reads the public JSON-LD of the page and never that record as a whole. When
 * the JobPosting JSON-LD script is empty (United's newer Workday-backed postings), only its public `description`
 * field is picked for the ad text; no other embedded field is returned or mapped.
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
/** The widget's largest page: it answers at most 500 rows whatever `size` asks. */
const PAGE = 500;
/** The widget answers nothing past this offset, so a board larger than this cannot be listed whole. */
const MAX_OFFSET = 10_000;
/**
 * The site's sort orders. None is stable across pages (ties reorder between requests, so a pass can skip rows that
 * shifted across a page edge), so the listing reads one order after another until it holds every hit. Measured on
 * RTX (3,338 hits): one pass of 500-row pages finds 3,255, the three together find all.
 */
const SORTS = ["", "Most recent", "Most relevant"] as const;
const PATH = /^[a-z]{2,6}\/[a-z]{2}$/;
const LANG = /^[a-z]{2}_[a-z]{2}$/;
const VOLATILE_FIELDS = new Set(["ml_skills", "ml_job_parser", "badge"]);

const pathOf = (source: SourceConfig) =>
  typeof source.params.path === "string" ? source.params.path : "us/en";
const langOf = (source: SourceConfig) =>
  typeof source.params.lang === "string" ? source.params.lang : "en_us";

/** The request body the site's own search page sends (everything but paging is its fixed default). */
const searchBody = (source: SourceConfig, from: number, sortBy: string): Json => ({
  lang: langOf(source),
  country: pathOf(source).split("/")[0] ?? "us",
  deviceType: "desktop",
  pageName: "search-results",
  ddoKey: "refineSearch",
  pageId: "page4",
  siteType: "external",
  sortBy,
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

/** The balanced JSON object starting at the first `{` after `start`, ignoring braces inside strings. */
function jsonObjectAt(text: string, start: number): string | undefined {
  const open = text.indexOf("{", start);
  if (open === -1) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return text.slice(open, i + 1);
  }
  return undefined;
}

/**
 * The public ad text from `phApp.ddo.jobDetail.data.job.description`, used only when the JSON-LD script is
 * present but empty. Only `description` is picked; the rest of the embedded requisition record is never kept.
 */
function embeddedDescription(root: HTMLElement): string | undefined {
  for (const script of root.querySelectorAll("script")) {
    const text = script.rawText;
    const at = text.indexOf("phApp.ddo");
    if (at === -1) continue;
    const eq = text.indexOf("=", at);
    if (eq === -1) continue;
    const raw = jsonObjectAt(text, eq + 1);
    if (!raw) continue;
    const ddo = obj(parseJsonLoosely(raw));
    const description = str(obj(obj(obj(ddo.jobDetail).data).job).description);
    if (description) return description;
  }
  return undefined;
}

/** The page's JobPosting JSON-LD, or a page with an empty script falls back to the public ad description. */
function parseJobPage(html: string): JsonObject {
  const root = parse(html);
  const ld = jobPostingLd(root);
  if (ld) return { jsonLd: ld };
  const description = embeddedDescription(root);
  if (description) return { description };
  throw new SchemaError("Phenom job page without JobPosting JSON-LD or embedded job description");
}

export const requestHosts = (source: SourceConfig): string[] => [source.key];

export const phenom: Platform = {
  id: "phenom",
  version: 4,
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
    const counts = new Set<number>();
    let capped = false;
    for (const sortBy of SORTS) {
      capped = false;
      for (let from = 0; ; ) {
        if (from >= MAX_OFFSET) {
          capped = true;
          break;
        }
        const response = obj(
          obj(
            (
              await ctx.http.postJson(
                `https://${source.key}/widgets`,
                searchBody(source, from, sortBy),
              )
            ).data,
          ).refineSearch,
        );
        const data = obj(response.data);
        if (
          response.status !== 200 ||
          !Array.isArray(data.jobs) ||
          typeof response.totalHits !== "number"
        )
          throw new SchemaError("Phenom widget answered an unexpected shape");
        counts.add(response.totalHits);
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
        // Advance by what came back, so a page shorter than asked skips nothing.
        from += data.jobs.length;
        if (data.jobs.length === 0 || from >= response.totalHits) break;
      }
      // The union counts only under one count for the whole run: ids from a larger, earlier board must not stand in
      // for a posting missing now.
      const [total] = counts;
      if (counts.size === 1 && total !== undefined && seen.size >= total)
        return { complete: true, emptyIsAuthoritative: false };
    }
    ctx.record({
      code: "pagination",
      message: capped
        ? `Phenom widget stops at offset ${MAX_OFFSET}; the listing holds ${seen.size} of ${[...counts].join("/")} hits`
        : `Phenom listing holds ${seen.size} of ${[...counts].join("/")} hits after every sort order`,
      // Non-retryable only when the cap, not a changing board, is why the last order fell short.
      ...(capped && counts.size === 1 ? { retryable: false } : {}),
    });
    return { complete: false, emptyIsAuthoritative: false };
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
    return Object.fromEntries(
      Object.entries(obj(listing)).filter(([key]) => !VOLATILE_FIELDS.has(key)),
    );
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
    const embedded = str(lookup(detail)("description"));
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
      description: describe(html, ...extraFragments, embedded ?? ""),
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
      postedAt: firstIso(postedDate, ldDatePosted),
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
