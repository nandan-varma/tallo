import type {
  CollectContext,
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

/** The finder clamps any larger `limit` to 200 rows (checked live with 500), so a short page is always a real gap. */
const PAGE = 200;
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

const finderUrl = (source: SourceConfig, site: string, limit: number, offset: number) => {
  const filters = filterParts(source);
  return (
    `${api(source)}/recruitingCEJobRequisitions?onlyData=true` +
    `&expand=requisitionList.secondaryLocations` +
    // Newest first keeps offsets stable while postings arrive; facetsList=NONE drops nine unread facet arrays.
    `&finder=findReqs;siteNumber=${site},limit=${limit},offset=${offset},keyword=,sortBy=POSTING_DATES_DESC,facetsList=NONE` +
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
 * differ from a probe of a site that cannot exist. Sources that really are the host default say so with
 * `params.defaultSite: true`.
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
  // Either signal alone counts: a typo'd site can share the newest posting or the total with the default.
  if (num(probe.TotalJobsCount) === total || probeFirst === real)
    throw new SchemaError(
      `Oracle Cloud siteNumber ${siteOf(source)} answers like the host's default site; ` +
        "if it is the host default, set params.defaultSite: true",
    );
}

export const oraclecloud: Platform = {
  id: "oraclecloud",
  version: 4,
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
    for (const name of ["selectedLocationsFacet", "selectedCategoriesFacet"] as const) {
      const value = source.params[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || !FACET_IDS.test(value))
        throw new Error(
          `Oracle Cloud params.${name} must be semicolon-separated numeric facet ids: ${source.key}`,
        );
    }
  },

  async *list(source, ctx) {
    let total = Number.POSITIVE_INFINITY;
    let complete = true;
    let siteChecked = false;
    for (let offset = 0; offset < total; offset += PAGE) {
      if (offset >= CAP) {
        complete = false;
        ctx.record({
          code: "pagination",
          message: `Oracle Cloud listing caps at ${CAP} results; board has ${total}`,
        });
        break;
      }
      const page = firstItem(
        (await ctx.http.getJson(finderUrl(source, siteOf(source), PAGE, offset))).data,
      );
      const count = num(page.TotalJobsCount);
      if (count === undefined)
        throw new SchemaError("Oracle Cloud response without TotalJobsCount");
      total = count;
      // A partition is our configuration; if it exceeds the finder cap it cannot list completely,
      // so fail fast and never let closure run on a truncated partition.
      if (offset === 0 && partitioned(source) && total > CAP) {
        ctx.record({
          code: "pagination",
          message: `Oracle Cloud partition ${source.key} has ${total} postings, over the ${CAP} cap`,
        });
        return { complete: false, emptyIsAuthoritative: false };
      }
      const jobs = rows(page.requisitionList, "requisitionList");
      if (!siteChecked && jobs.length > 0) {
        await assertNotHostDefault(source, ctx, count, jobs[0]?.Id);
        siteChecked = true;
      }
      for (const job of jobs) {
        const postingId = id(job.Id);
        if (!postingId) throw new SchemaError("Oracle Cloud requisition without Id");
        yield { id: postingId, listing: job } satisfies RawPosting;
      }
      if (jobs.length < PAGE && offset + jobs.length < total) {
        complete = false;
        ctx.record({ code: "pagination", message: `Short page at offset ${offset}` });
        // The finder can omit rows within a page while later offsets still contain jobs.
        // Keep collecting those pages, but never infer closure from the incomplete listing.
      }
    }
    return { complete, emptyIsAuthoritative: false };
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
    const city = str(obj(arr(j("workLocation"))[0]).TownOrCity);
    const applyUrl = `https://${hostOf(source)}/hcmUI/CandidateExperience/en/sites/${sitePath}/job/${postingId}`;
    const secondary = [
      ...arr(lookup(detail)("secondaryLocations")),
      ...arr(lookup(listing)("secondaryLocations")),
    ];
    return {
      postingId,
      title: str(j("Title")) ?? "",
      url: applyUrl,
      applyUrl,
      description:
        describe(
          j("ExternalDescriptionStr"),
          j("ExternalResponsibilitiesStr"),
          j("ExternalQualificationsStr"),
        ) || describe(j("ShortDescriptionStr")),
      locations: locations([
        { text: j("PrimaryLocation"), hints: { city, countryCode: country } },
        ...secondary.map((s) => ({
          text: obj(s).Name,
          hints: { countryCode: str(obj(s).CountryCode) },
        })),
      ]),
      workMode: workModeOf(j("WorkplaceType"), WORK_MODES),
      department: str(j("Department")) ?? str(j("Category")),
      team: str(j("JobFamily")) ?? str(j("JobFunction")),
      employmentType: str(j("JobSchedule")),
      requisitionId: str(j("RequisitionId")),
      postedAt: str(j("ExternalPostedStartDate")) ?? str(j("PostedDate")),
      expiresAt: str(j("ExternalPostedEndDate")) ?? str(j("PostingEndDate")),
      compensation: [],
      experience: [],
      extras: definedOnly({
        language: str(j("Language")),
        businessUnit: str(j("BusinessUnit")),
        jobFunction: str(j("JobFunction")),
        jobGrade: str(j("JobGrade")),
        workplaceTypeCode: str(j("WorkplaceTypeCode")),
        workplaceType: str(j("WorkplaceType")),
      }),
    };
  },
};
