import type {
  CollectContext,
  Json,
  JsonObject,
  Platform,
  RawPosting,
  SourceConfig,
} from "@tallo/contracts";
import { arr, isObject, num, obj, str } from "@tallo/contracts";
import {
  describe,
  firstIso,
  locations,
  lookup,
  PostingGone,
  rows,
  SchemaError,
  strings,
} from "../kit.ts";

/**
 * Apple's public jobs API. `POST /api/v1/search` lists twenty postings a page (no auth); the
 * `GET /api/v1/jobDetails/<id>` detail carries the full description, responsibilities,
 * qualifications and the source's Pay & Benefits footers. The search payload has no description,
 * so detail is one request per changed posting. The older browser-session route is not needed.
 */
const HOST = "https://jobs.apple.com";
const SEARCH = `${HOST}/api/v1/search`;
const DETAIL = `${HOST}/api/v1/jobDetails/`;
const PAGE_SIZE = 20;
const MAX_PAGES = 1000;

const section = (heading: string, value: unknown): string | undefined => {
  const text = str(value);
  return text ? `<h3>${heading}</h3>${text}` : undefined;
};

const bool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const unique = (values: (string | undefined)[]): string[] => [
  ...new Set(values.filter((value): value is string => value !== undefined)),
];

/** One Apple location: the typed place plus the extra structured fields kept in extras. */
function locationOf(entry: unknown) {
  const place = obj(entry);
  const city = str(place.city);
  const region = str(place.stateProvince);
  const country = str(place.countryName);
  const name = str(place.name);
  const metro = str(place.metro);
  const postalCode = str(place.zipCode);
  const area = str(place.region);
  return {
    location: {
      text: [city, region, country].filter(Boolean).join(", ") || name || country,
      hints: { city, region, country },
    },
    metro,
    postalCode,
    area,
  };
}

const searchBody = (page: number) => ({
  query: "",
  filters: {},
  page,
  locale: "en-us",
  sort: "newest",
  format: { longDate: "MMMM D, YYYY", mediumDate: "MMM D, YYYY" },
});

/** Canonical public detail path: Apple uses the job number (REQ) or position id (PIPE) plus the title slug. */
function detailUrl(number: string, slug: string | undefined): string {
  return `${HOST}/en-us/details/${encodeURIComponent(number)}${slug ? `/${slug}` : ""}`;
}

/** The `en_US` Pay & Benefits footer(s), which Apple states separately from the role description. */
function footerSections(detail: Json): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const footer of arr(obj(detail).postingFooters)) {
    for (const entry of arr(obj(obj(footer).localizations).en_US)) {
      const e = obj(entry);
      const name = str(e.name);
      const content = str(e.content);
      const key = `${name ?? ""}\n${content ?? ""}`;
      if (!content || seen.has(key)) continue;
      seen.add(key);
      out.push(`${name ? `<h3>${name}</h3>` : ""}${content}`);
    }
  }
  return out;
}

/** Internal ids/flags, locale and translation copies, and UI-only state. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.managedPipelineRole",
  "listing.jobPositionId",
  "listing.isMultiLocation",
  "listing.postExternal",
  "listing.localeInfo.*",
  "listing.team.teamID",
  "listing.team.teamCode",
  "listing.locations[].postLocationId",
  "listing.locations[].countryID",
  "listing.locations[].level",
  "detail.id",
  "detail.managedPipelineRole",
  "detail.pipelineType",
  "detail.internalDetails",
  "detail.isFavorited",
  "detail.longPostingDate",
  "detail.localeInfo.*",
  "detail.localeLanguages[].*",
  "detail.localeLocation[].*",
  "detail.localizations.*",
  "detail.translations.*",
  "detail.postLocationLocaleLanguage.*",
  "detail.postingPostLocationData.*",
  "detail.questionarieTemplateID",
  "detail.resubmitted",
  "detail.roleLocationSelection",
  "detail.selectedLocale",
  "detail.selfDisclosureConfig.*",
  "detail.submitted",
  "detail.talentLimitDetails.*",
  "detail.translationCd",
  "detail.uaeIndicator",
  "detail.usaIndicator",
  "detail.postingFooters[].postLocationId",
  "detail.postingFooters[].localizations.en_US[].displayOrder",
  "detail.postingFooters[].localizations.en_US[].label",
  "detail.postingFooters[].localizations.ja_JP[].*",
  "detail.postingFooters[].localizations.th_TH[].*",
  "detail.locations[].id",
  "detail.locations[].code",
  "detail.locations[].countryID",
  "detail.locations[].level",
  "detail.locations[].active",
  "detail.locations[].postLocationCountryID",
  "detail.locations[].postingIdentifier",
  "detail.locations[].showPayAndBenefits",
  "detail.locations[].promotedOnLinkedIn",
] as const;

export const apple: Platform = {
  id: "apple",
  version: 5,
  hosts: ["jobs.apple.com"],

  validate(source) {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(source.key))
      throw new Error(`Invalid apple key: ${source.key}`);
  },

  async *list(_source: SourceConfig, ctx: CollectContext) {
    const seen = new Set<string>();
    let total: number | undefined;
    let shifted = false;
    // Postings that share a posted date have no stable order, so one pass can repeat a row on two pages and miss
    // another (2 of 6,772, checked live 2026-12-31). A second pass fills the gap; the union counts as whole when the
    // count held across both passes and the union matches it. A posting closing while another opens between the
    // passes keeps the count and could hide one missed twice: accepted, as rare as any count-based proof's gap.
    for (let pass = 1; pass <= 2 && !(total !== undefined && seen.size === total); pass++) {
      let pages = Number.POSITIVE_INFINITY;
      for (let page = 1; page <= pages; page++) {
        if (page > MAX_PAGES) throw new SchemaError(`Apple paged past ${MAX_PAGES} pages`);
        const body = (await ctx.http.postJson(SEARCH, searchBody(page))).data;
        const res = obj(body).res;
        if (!Array.isArray(obj(res).searchResults))
          throw new SchemaError("Apple search response has no searchResults array");
        const jobs = rows(obj(res).searchResults, "searchResults");
        const reportedTotal = num(obj(res).totalRecords);
        if (
          reportedTotal === undefined ||
          !Number.isSafeInteger(reportedTotal) ||
          reportedTotal < 0
        )
          throw new SchemaError("Apple search response has no valid totalRecords");
        if (total === undefined) total = reportedTotal;
        // New or expired postings shift the offset window; the listing is not provably whole.
        else if (reportedTotal !== total) shifted = true;
        if (page === 1) {
          pages = reportedTotal === 0 ? 1 : Math.ceil(reportedTotal / PAGE_SIZE);
          if (jobs.length === 0 && reportedTotal > 0)
            throw new SchemaError("Apple reported postings but the first page is empty");
        }
        for (const job of jobs) {
          const id = str(job.id);
          if (!id) throw new SchemaError("Apple search row without an id");
          if (!str(job.postingTitle)) throw new SchemaError(`Apple posting ${id} without a title`);
          if (seen.has(id)) continue;
          seen.add(id);
          yield { id, listing: job } satisfies RawPosting;
        }
      }
      if (shifted) break;
    }
    const complete = !shifted && seen.size === total;
    if (!complete)
      ctx.record({
        code: "pagination",
        message: shifted
          ? "Apple's posting count changed while listing"
          : `Apple search listed ${seen.size} distinct postings of ${total} in two passes`,
      });
    return {
      complete,
      // This is the fixed public Apple board; an empty answer is a genuinely empty board.
      emptyIsAuthoritative: true,
    };
  },

  async detail(_source, posting, ctx) {
    let body: Json;
    try {
      body = (await ctx.http.getJson(`${DETAIL}${encodeURIComponent(posting.id)}`)).data;
    } catch (error) {
      // A posting withdrawn after the search was read answers 404 `jobsite.general.serviceError`
      // (checked live).
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`Apple job ${posting.id} is gone (404)`);
      throw error;
    }
    const detail = obj(body).res;
    if (!isObject(detail) || !str(detail.postingTitle) || !str(detail.id))
      throw new SchemaError(`Apple detail ${posting.id} has no posting title or id`);
    return detail;
  },

  /**
   * A new-pipeline (`PIPE-`) search row states `postDateInGMT` as the moment of the request, so it differs on
   * every listing. Left in, every run sees every such posting as changed and refetches its detail.
   */
  fingerprint: (listing) => {
    const { postDateInGMT, ...stable } = obj(listing);
    return stable;
  },

  map({ id, listing, detail }) {
    const row = lookup(listing);
    const j = lookup(detail);
    const detailTeamNames = strings(j("teamNames"));
    const listingTeam = obj(row("team"));
    const listingTeamName = str(listingTeam.teamName);
    const teams =
      detailTeamNames.length > 0 ? detailTeamNames : listingTeamName ? [listingTeamName] : [];
    const jobNumber = str(j("jobNumber"));
    const detailReqId = str(j("reqId"));
    const listingReqId = str(row("reqId"));
    const detailPositionId = str(j("positionId"));
    const listingPositionId = str(row("positionId"));
    const listingId = str(row("id"));
    const number = jobNumber ?? detailPositionId ?? listingPositionId ?? listingId ?? id;
    const detailSlug = str(j("transformedPostingTitle"));
    const listingSlug = str(row("transformedPostingTitle"));
    const slug = detailSlug ?? listingSlug;
    const postingDateMeta = str(j("postingDateMeta"));
    const detailPostDate = str(j("postDateInGMT"));
    const listingPostDate = str(row("postDateInGMT"));
    const postedAt = firstIso(postingDateMeta, detailPostDate, listingPostDate);
    const detailHome = bool(j("homeOffice"));
    const listingHome = bool(row("homeOffice"));
    const homeOffice = detailHome ?? listingHome;
    const detailType = str(j("type"));
    const listingType = str(row("type"));
    const type = detailType ?? listingType;
    const detailEmploymentType = str(j("employmentType"));
    const listingEmploymentType = str(row("employmentType"));
    const employmentType = detailEmploymentType ?? listingEmploymentType;
    // Search rows state weekly hours for some roles whose detail does not repeat them.
    const detailHours = num(j("standardWeeklyHours"));
    const listingHours = num(row("standardWeeklyHours"));
    const weeklyHours = detailHours ?? listingHours;
    const detailPlaces = arr(j("locations")).map(locationOf);
    const listingPlaces = arr(row("locations")).map(locationOf);
    const places = detailPlaces.length > 0 ? detailPlaces : listingPlaces;
    const jobType = str(j("jobType"));
    const highJobTitle = str(j("highJobTitle"));
    const questionCategories = strings(j("questionCategories"));
    const detailPostingDate = str(j("postingDate"));
    const listingPostingDate = str(row("postingDate"));
    const postingDate = detailPostingDate ?? listingPostingDate;
    const detailSummary = str(j("jobSummary"));
    const listingSummary = str(row("jobSummary"));
    const jobSummary = detailSummary ?? listingSummary;
    const detailTitle = str(j("postingTitle"));
    const listingTitle = str(row("postingTitle"));
    const title = detailTitle ?? listingTitle ?? "";
    const metros = unique(places.map((entry) => entry.metro));
    const postalCodes = unique(places.map((entry) => entry.postalCode));
    const regions = unique(places.map((entry) => entry.area));
    return {
      postingId: id,
      title,
      url: detailUrl(number, slug),
      description: describe(
        jobSummary,
        section("Description", j("description")),
        section("Responsibilities", j("responsibilities")),
        section("Minimum qualifications", j("minimumQualifications")),
        section("Preferred qualifications", j("preferredQualifications")),
        ...footerSections(obj(detail)),
      ),
      locations: locations(places.map((entry) => entry.location)),
      ...(homeOffice === true ? { workMode: "remote" as const } : {}),
      ...(teams[0] ? { department: teams[0] } : {}),
      ...(employmentType ? { employmentType } : {}),
      requisitionId: jobNumber ?? detailReqId ?? listingReqId,
      ...(postedAt ? { postedAt } : {}),
      compensation: [],
      experience: [],
      extras: {
        ...(teams.length ? { teams } : {}),
        ...(jobType ? { jobType } : {}),
        ...(highJobTitle ? { highJobTitle } : {}),
        ...(weeklyHours !== undefined ? { standardWeeklyHours: weeklyHours } : {}),
        ...(homeOffice !== undefined ? { homeOffice } : {}),
        ...(type ? { type } : {}),
        ...(postingDate ? { postingDate } : {}),
        ...(questionCategories.length ? { questionCategories } : {}),
        ...(metros.length ? { locationMetros: metros } : {}),
        ...(postalCodes.length ? { locationPostalCodes: postalCodes } : {}),
        ...(regions.length ? { locationRegions: regions } : {}),
      } satisfies JsonObject,
    };
  },
};
