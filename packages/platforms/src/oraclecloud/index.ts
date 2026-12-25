import type {
  CollectContext,
  Json,
  JsonObject,
  Platform,
  RawPosting,
  SourceConfig,
  WorkMode,
} from "@tallo/contracts";
import { arr, id, num, obj, str } from "@tallo/contracts";
import {
  COMMON_WORK_MODES,
  definedOnly,
  describe,
  locations,
  lookup,
  rows,
  SchemaError,
  workModeOf,
} from "../kit.ts";

/** The finder clamps any larger `limit` to 200 rows (checked live with 500). */
const PAGE = 200;
/**
 * The most of a board's count the finder may leave unlisted in both orders for the listing to count as whole. Measured
 * 2026-12-25 on six tenants: 1 to 5 rows, 0.06% to 0.64% of the count. A larger gap is not explained by that.
 */
const UNLISTED_SHARE = 0.01;
/** The finder answers at most 10,000 results per query; offset 10000 is an empty page, not an error. */
const CAP = 10_000;
/** Recruiting pods seen in seeds: `<tenant>.fa.oraclecloud.com`, `.fa.us2.`, `.fa.ocs.`. Not all of `*.oraclecloud.com`. */
const HOST = /^[a-z0-9-]+\.fa\.(?:(?:us2|us6|em2|em3|em5|ocs)\.)?oraclecloud\.com$/;
/** Tenants that serve their Oracle site on their own host (jobs.dell.com sends candidates to this one). */
const CUSTOM_HOSTS = ["enterpriseplatform.dell.com"];
const SITE = /^[A-Za-z0-9_]+$/;
/** A partitioned source's key is `host/label`; the host is the same Oracle site, the label keeps the id unique. */
const PARTITION = /^[A-Za-z0-9._-]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FACET_IDS = /^\d+(;\d+)*$/;
/** Finder query filters that partition a board. Each one is trusted source config and validated by `validate`. */
const FILTERS = [
  "postingStartDate",
  "postingEndDate",
  "selectedLocationsFacet",
  "selectedCategoriesFacet",
  "selectedOrganizationsFacet",
] as const;
/** A siteNumber no board uses. Oracle answers it with the host's default site, which is what exposes a typo. */
const NO_SUCH_SITE = "CX_TALLO_NO_SUCH_SITE";

/** Oracle's `WorkplaceType` values, exactly as stated. */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
};

/** A real calendar date in `YYYY-MM-DD` form. */
function validDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

const keyParts = (source: SourceConfig): { host: string; partition?: string } => {
  const slash = source.key.indexOf("/");
  if (slash === -1) return { host: source.key };
  return { host: source.key.slice(0, slash), partition: source.key.slice(slash + 1) };
};
/** The host part of a partitioned key (`host/label`), used by every URL builder. */
const hostOf = (source: SourceConfig): string => keyParts(source).host;

export const requestHosts = (source: SourceConfig): string[] => {
  const host = hostOf(source);
  if (CUSTOM_HOSTS.includes(host)) return [host];
  if (!HOST.test(host)) return [];
  const key = host.toLowerCase();
  return [key.slice(key.indexOf(".") + 1)];
};
const api = (source: SourceConfig) => `https://${hostOf(source)}/hcmRestApi/resources/latest`;
const siteOf = (source: SourceConfig) => String(source.params.siteNumber ?? "");

const filterParts = (source: SourceConfig) =>
  FILTERS.flatMap((name) => {
    const value = source.params[name];
    return typeof value === "string" && value !== "" ? [`${name}=${value}`] : [];
  });
const partitioned = (source: SourceConfig) =>
  keyParts(source).partition !== undefined || filterParts(source).length > 0;

type Order = "POSTING_DATES_DESC" | "POSTING_DATES_ASC";

const finderUrl = (
  source: SourceConfig,
  site: string,
  limit: number,
  offset: number,
  order: Order = "POSTING_DATES_DESC",
) => {
  const filters = filterParts(source);
  return (
    `${api(source)}/recruitingCEJobRequisitions?onlyData=true` +
    `&expand=requisitionList.secondaryLocations` +
    // Newest first keeps offsets stable while postings arrive; facetsList=NONE drops nine unread facet arrays.
    `&finder=findReqs;siteNumber=${site},limit=${limit},offset=${offset},keyword=,sortBy=${order},facetsList=NONE` +
    (filters.length > 0 ? `,${filters.join(",")}` : "")
  );
};

/** The first item of a finder response; a missing item is a shape change, never an empty board. */
function firstItem(data: unknown): JsonObject {
  const [item] = rows(obj(data).items, "items");
  if (!item) throw new SchemaError("Oracle Cloud response without items");
  return item;
}

/**
 * A wrong siteNumber silently reads the host's default board, so the first non-empty page must
 * differ from a probe of a site that cannot exist. Distinct real sites can share the newest posting or
 * the total with the host default (edmn/hcwp share only the newest posting), so both signals must match.
 * Sources that really are the host default say so with `params.defaultSite: true`.
 */
async function assertNotHostDefault(
  source: SourceConfig,
  ctx: CollectContext,
  total: number,
  firstId: unknown,
): Promise<void> {
  if (source.params.defaultSite === true || total === 0) return;
  const real = id(firstId);
  if (real === undefined) return;
  const probe = firstItem((await ctx.http.getJson(finderUrl(source, NO_SUCH_SITE, 1, 0))).data);
  const probeFirst = id(rows(probe.requisitionList, "requisitionList")[0]?.Id);
  if (num(probe.TotalJobsCount) === total && probeFirst === real)
    throw new SchemaError(
      `Oracle Cloud siteNumber ${siteOf(source)} answers like the host's default site; ` +
        "if it is the host default, set params.defaultSite: true",
    );
}

/** A stated scalar fact: trimmed string, finite number or boolean, else unstated. */
const scalar = (value: unknown): Json | undefined => {
  if (typeof value === "string") return str(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return undefined;
};

/** Oracle's `requisitionFlexFields` prompt/value pairs, dropping blank or over-500-char text. */
function flexFields(value: unknown): JsonObject | undefined {
  const out: JsonObject = {};
  for (const entry of arr(value)) {
    const field = obj(entry);
    const prompt = str(field.Prompt);
    const raw = field.Value;
    const val =
      typeof raw === "string"
        ? str(raw)
        : typeof raw === "number" && Number.isFinite(raw)
          ? raw
          : typeof raw === "boolean"
            ? raw
            : undefined;
    if (!prompt || val === undefined) continue;
    if (typeof val === "string" && val.length > 500) continue;
    out[prompt] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Source fields deliberately not stored: internal numeric ids and API links, geo coordinates/location
 * plumbing, internal or boilerplate HTML, recruiter/contact personal data, marketing/search flags,
 * thumbnail image URLs, district codes and empty placeholder profile/version fields.
 */
export const IGNORED_FIELDS = [
  "Id",
  "ApplyWhenNotPostedFlag",
  "BeFirstToApplyFlag",
  "HotJobFlag",
  "TrendingFlag",
  "Relevancy",
  "Distance",
  "BusinessUnitId",
  "LegalEmployerId",
  "OrganizationId",
  "GeographyId",
  "GeographyNodeId",
  "JobFamilyId",
  "ObjectVerNumberProfile",
  "ExternalContactName",
  "ExternalContactEmail",
  "HiringManager",
  "CorporateDescriptionStr",
  "OrganizationDescriptionStr",
  "InternalQualificationsStr",
  "InternalResponsibilitiesStr",
  "MediaThumbURL",
  "links[].href",
  "links[].kind",
  "links[].name",
  "links[].rel",
  "primaryLocationCoordinates[].CountryCode",
  "primaryLocationCoordinates[].GeographyId",
  "primaryLocationCoordinates[].GeographyNodeId",
  "primaryLocationCoordinates[].Latitude",
  "primaryLocationCoordinates[].Longitude",
  "primaryLocationCoordinates[].links[].href",
  "primaryLocationCoordinates[].links[].kind",
  "primaryLocationCoordinates[].links[].name",
  "primaryLocationCoordinates[].links[].rel",
  "requisitionFlexFields[].ControlType",
  "requisitionFlexFields[].SequenceNumber",
  "requisitionFlexFields[].links[].href",
  "requisitionFlexFields[].links[].kind",
  "requisitionFlexFields[].links[].name",
  "requisitionFlexFields[].links[].rel",
  "skills[].ContentItemId",
  "skills[].SectionId",
  "skills[].SectionName",
  "skills[].SkillId",
  "skills[].SkillType",
  "skills[].links[].href",
  "skills[].links[].kind",
  "skills[].links[].name",
  "skills[].links[].rel",
  "workLocation[].LocationId",
  "workLocation[].Country",
  "workLocation[].Latitude",
  "workLocation[].Longitude",
  "workLocation[].Region1",
  "workLocation[].Region2",
  "workLocation[].Region3",
  "secondaryLocations[].GeographyId",
  "secondaryLocations[].GeographyNodeId",
  "secondaryLocations[].Latitude",
  "secondaryLocations[].Longitude",
  "secondaryLocations[].RequisitionLocationId",
] as const;

export const oraclecloud: Platform = {
  id: "oraclecloud",
  version: 5,
  hosts: [
    "*.fa.oraclecloud.com",
    ...["us2", "us6", "em2", "em3", "em5", "ocs"].map((pod) => `*.fa.${pod}.oraclecloud.com`),
    ...CUSTOM_HOSTS,
  ],
  validate(source) {
    const { host, partition } = keyParts(source);
    if (!HOST.test(host) && !CUSTOM_HOSTS.includes(host))
      throw new Error(
        `Oracle Cloud key must be a *.fa[.us2|.us6|.em2|.em3|.em5|.ocs].oraclecloud.com host or one of ${CUSTOM_HOSTS.join(", ")}: ${source.key}`,
      );
    if (source.key.includes("/") && (partition === undefined || !PARTITION.test(partition)))
      throw new Error(`Oracle Cloud partition key must be host/label: ${source.key}`);
    if (!SITE.test(siteOf(source)))
      throw new Error(`Oracle Cloud source needs params.siteNumber: ${source.key}`);
    if (source.params.defaultSite !== undefined && typeof source.params.defaultSite !== "boolean")
      throw new Error(`Oracle Cloud params.defaultSite must be true or false: ${source.key}`);
    for (const name of ["postingStartDate", "postingEndDate"] as const) {
      const value = source.params[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || !DATE.test(value) || !validDate(value))
        throw new Error(`Oracle Cloud params.${name} must be a YYYY-MM-DD date: ${source.key}`);
    }
    const start = source.params.postingStartDate;
    const end = source.params.postingEndDate;
    if (typeof start === "string" && typeof end === "string" && start > end)
      throw new Error(
        `Oracle Cloud params.postingStartDate is after postingEndDate: ${source.key}`,
      );
    for (const name of [
      "selectedLocationsFacet",
      "selectedCategoriesFacet",
      "selectedOrganizationsFacet",
    ] as const) {
      const value = source.params[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || !FACET_IDS.test(value))
        throw new Error(
          `Oracle Cloud params.${name} must be semicolon-separated numeric facet ids: ${source.key}`,
        );
    }
  },

  async *list(source, ctx) {
    const seen = new Set<string>();
    let total = Number.POSITIVE_INFINITY;
    let siteChecked = false;
    /**
     * One pass over the finder in `order` at `limit` rows a page, noting every id it lists in `listed` and the count
     * it reports in `counts`; false when it stopped at a cap.
     */
    async function* pass(
      order: Order,
      limit: number,
      listed: Set<string>,
      counts: Set<number>,
    ): AsyncGenerator<RawPosting, boolean> {
      for (let offset = 0; offset < total; offset += limit) {
        if (offset >= CAP) {
          ctx.record({
            code: "pagination",
            message: `Oracle Cloud listing caps at ${CAP} results; board has ${total}`,
            retryable: false,
          });
          return false;
        }
        const page = firstItem(
          (await ctx.http.getJson(finderUrl(source, siteOf(source), limit, offset, order))).data,
        );
        const count = num(page.TotalJobsCount);
        if (count === undefined)
          throw new SchemaError("Oracle Cloud response without TotalJobsCount");
        total = count;
        counts.add(count);
        // A partition is our configuration; if it exceeds the finder cap it cannot list completely,
        // so fail fast and never let closure run on a truncated partition.
        if (offset === 0 && partitioned(source) && total > CAP) {
          ctx.record({
            code: "pagination",
            message: `Oracle Cloud partition ${source.key} has ${total} postings, over the ${CAP} cap`,
            retryable: false,
          });
          return false;
        }
        const jobs = rows(page.requisitionList, "requisitionList");
        if (!siteChecked && jobs.length > 0) {
          await assertNotHostDefault(source, ctx, count, jobs[0]?.Id);
          siteChecked = true;
        }
        for (const job of jobs) {
          const postingId = id(job.Id);
          if (!postingId) throw new SchemaError("Oracle Cloud requisition without Id");
          listed.add(postingId);
          if (seen.has(postingId)) continue;
          seen.add(postingId);
          yield { id: postingId, listing: job } satisfies RawPosting;
        }
      }
      return true;
    }
    const counts = new Set<number>();
    const newestFirst = new Set<string>();
    if (!(yield* pass("POSTING_DATES_DESC", PAGE, newestFirst, counts)))
      return { complete: false, emptyIsAuthoritative: false };
    if (counts.size === 1 && seen.size >= total)
      return { complete: true, emptyIsAuthoritative: false };
    // Many tenants count a few requisitions the finder never lists: one page comes back short, at the same offset on
    // every try. Read once more oldest first, one row a page shorter (the finder honors 199, checked live), so the
    // page edges rarely fall on the same rows: a row lost at an edge shows up there, while a counted but unlisted row
    // is missing again. The listing is whole only when both passes list exactly the same set under one unchanged
    // count, at most UNLISTED_SHARE short of it. That share is the residual risk accepted: a listed row both passes
    // miss would be taken for an unlisted one.
    const oldestFirst = new Set<string>();
    if (!(yield* pass("POSTING_DATES_ASC", PAGE - 1, oldestFirst, counts)))
      return { complete: false, emptyIsAuthoritative: false };
    // A tenant can serve duplicate rows for a posting; the newer-first pass at 200 then fills its page budget
    // with duplicates and leaves distinct postings unlisted, while the 199 pass covers them (ibnjjb: 2 rows).
    // If together the passes hold every counted posting under one unchanged count, the listing is whole.
    if (counts.size === 1 && seen.size >= total)
      return { complete: true, emptyIsAuthoritative: false };
    const same =
      counts.size === 1 &&
      oldestFirst.size === newestFirst.size &&
      [...newestFirst].every((postingId) => oldestFirst.has(postingId));
    if (same && total - seen.size <= Math.ceil(total * UNLISTED_SHARE))
      return { complete: true, emptyIsAuthoritative: false };
    ctx.record({
      code: "pagination",
      message: `Oracle Cloud listing is not confirmed: ${newestFirst.size} newest first, ${oldestFirst.size} oldest first, ${seen.size} in all, counts ${[...counts].join("/")}`,
    });
    return { complete: false, emptyIsAuthoritative: false };
  },

  async detail(source, posting, ctx) {
    const url =
      `${api(source)}/recruitingCEJobRequisitionDetails?expand=all` +
      `&finder=ById;Id="${encodeURIComponent(posting.id)}",siteNumber=${siteOf(source)}`;
    return firstItem((await ctx.http.getJson(url)).data);
  },

  fingerprint: (listing) => {
    // Relevancy, distance and marketing flags change per query; they must not trigger a detail refetch.
    const { Relevancy, Distance, TrendingFlag, HotJobFlag, BeFirstToApplyFlag, ...stable } =
      obj(listing);
    return stable;
  },

  map({ id: postingId, listing, detail }, source) {
    const j = lookup(detail, listing);
    const sitePath = str(source.params.sitePath) ?? siteOf(source);
    const country = str(j("PrimaryLocationCountry"));
    // The detail's structured work location names the city; Region1/Region2 are not ISO regions.
    const workLocation = arr(j("workLocation"));
    const loc = obj(workLocation[0]);
    const city = str(loc.TownOrCity);
    const applyUrl = `https://${hostOf(source)}/hcmUI/CandidateExperience/en/sites/${sitePath}/job/${postingId}`;
    const secondary = [
      ...arr(lookup(detail)("secondaryLocations")),
      ...arr(lookup(listing)("secondaryLocations")),
    ];
    const externalDescription = describe(
      j("ExternalDescriptionStr"),
      j("ExternalResponsibilitiesStr"),
      j("ExternalQualificationsStr"),
    );
    const shortDescription = describe(j("ShortDescriptionStr"));
    const externalPostedStart = str(j("ExternalPostedStartDate"));
    const postedDate = str(j("PostedDate"));
    const externalPostedEnd = str(j("ExternalPostedEndDate"));
    const postingEndDate = str(j("PostingEndDate"));
    const departmentName = str(j("Department"));
    const category = str(j("Category"));
    const jobFamily = str(j("JobFamily"));
    const jobFunction = str(j("JobFunction"));
    const jobSchedule = str(j("JobSchedule"));
    const workMonths = scalar(j("WorkMonths"));
    const workDurationMonths = scalar(j("WorkDurationMonths"));
    const workYears = scalar(j("WorkYears"));
    const workDurationYears = scalar(j("WorkDurationYears"));
    const flex = flexFields(j("requisitionFlexFields"));
    const skills = [
      ...new Set(
        arr(j("skills")).flatMap((entry) => {
          const skill = str(obj(entry).Skill);
          return skill ? [skill] : [];
        }),
      ),
    ];
    return {
      postingId,
      title: str(j("Title")) ?? "",
      url: applyUrl,
      applyUrl,
      description: externalDescription || shortDescription,
      locations: locations([
        { text: j("PrimaryLocation"), hints: { city, countryCode: country } },
        ...secondary.map((s) => ({
          text: obj(s).Name,
          hints: { countryCode: str(obj(s).CountryCode) },
        })),
      ]),
      workMode: workModeOf(j("WorkplaceType"), WORK_MODES),
      department: departmentName ?? category,
      team: jobFamily ?? jobFunction,
      employmentType: jobSchedule,
      requisitionId: str(j("RequisitionId")),
      postedAt: externalPostedStart ?? postedDate,
      expiresAt: externalPostedEnd ?? postingEndDate,
      compensation: [],
      experience: [],
      extras: definedOnly({
        language: str(j("Language")),
        businessUnit: str(j("BusinessUnit")),
        jobFunction,
        jobGrade: str(j("JobGrade")),
        workplaceTypeCode: str(j("WorkplaceTypeCode")),
        workplaceType: str(j("WorkplaceType")),
        contentLocale: str(j("ContentLocale")),
        contractType: scalar(j("ContractType")),
        domesticTravelRequired: scalar(j("DomesticTravelRequired")),
        internationalTravelRequired: scalar(j("InternationalTravelRequired")),
        jobFunctionCode: str(j("JobFunctionCode")),
        jobLevel: scalar(j("JobLevel")),
        managerLevel: scalar(j("ManagerLevel")),
        jobShift: scalar(j("JobShift")),
        jobType: scalar(j("JobType")),
        legalEmployer: str(j("LegalEmployer")),
        numberOfOpenings: scalar(j("NumberOfOpenings")),
        organization: str(j("Organization")),
        otherRequisitionTitle: str(j("OtherRequisitionTitle")),
        requisitionType: str(j("RequisitionType")),
        studyLevel: str(j("StudyLevel")),
        workerType: str(j("WorkerType")),
        workDays: scalar(j("WorkDays")),
        workHours: scalar(j("WorkHours")),
        workMonths: workMonths ?? workDurationMonths,
        workYears: workYears ?? workDurationYears,
        addressLine1: str(loc.AddressLine1),
        addressLine2: str(loc.AddressLine2),
        addressLine3: str(loc.AddressLine3),
        addressLine4: str(loc.AddressLine4),
        building: str(loc.Building),
        locationName: str(loc.LocationName),
        postalCode: str(loc.PostalCode),
        ...(skills.length ? { skills } : {}),
        ...(flex ? { flexFields: flex } : {}),
      }),
    };
  },
};
