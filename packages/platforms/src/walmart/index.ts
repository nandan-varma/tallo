import type { Json, JsonObject, Money, Platform, RawPosting } from "@tallo/contracts";
import { arr, isObject, num, obj, str } from "@tallo/contracts";
import {
  definedOnly,
  describe,
  locations,
  lookup,
  PostingGone,
  SchemaError,
  strings,
} from "../kit.ts";

/**
 * Walmart careers (careers.walmart.com, covering Walmart, Sam's Club and Walmart Global Tech). The
 * site's search API and `/results` are disallowed by robots.txt, so this reads only what it allows:
 * `sitemap.xml` lists every posting page (`/us/en/jobs/R-<id>`, no dates) and each page embeds the full
 * record in `__NEXT_DATA__` (`pageProps.jobDetails`). The listing is therefore ids only and the detail
 * call fetches the page, once per new posting.
 */
const HOST = "https://careers.walmart.com";
const SITEMAP = `${HOST}/sitemap.xml`;
const JOB_URL = /<loc>https:\/\/careers\.walmart\.com\/us\/en\/jobs\/(R-\d{1,12})<\/loc>/g;
const NEXT_DATA = /<script id="?__NEXT_DATA__"?[^>]*>(.*?)<\/script>/s;

const named = (value: unknown): string | undefined => str(obj(value).value);

/** One source `{id, value}` option, both cells read; undefined when the source states neither. */
function namedEntry(value: unknown): JsonObject | undefined {
  const option = obj(value);
  const id = str(option.id);
  const label = str(option.value);
  return id === undefined && label === undefined ? undefined : definedOnly({ id, value: label });
}

function namedEntries(value: unknown): JsonObject[] | undefined {
  const entries = arr(value)
    .map(namedEntry)
    .filter((entry): entry is JsonObject => entry !== undefined);
  return entries.length > 0 ? entries : undefined;
}

/** Distinct strings in a source description map (`{101: "...", 102: "..."}`), in source order. */
function descriptions(value: unknown): string[] {
  const seen = new Set<string>();
  for (const entry of Object.values(obj(value))) {
    const text = str(entry);
    if (text) seen.add(text);
  }
  return [...seen];
}

/** Stated qualification prose as a description section, with every stated item. */
function qualificationSection(heading: string, value: unknown): string | undefined {
  const items = strings(value);
  if (items.length === 0) return undefined;
  return `<h3>${heading}</h3><ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;
}

/** The Next page's own route for an expired id, not a substring of the HTML. */
function isNotFoundPage(data: unknown): boolean {
  const page = obj(obj(obj(data).props).pageProps);
  for (const key of ["pagePath", "path"]) {
    const path = str(page[key]);
    if (path?.endsWith("/job-not-found") === true) return true;
  }
  const query = obj(obj(data).query);
  const queryPage = query.page;
  return (
    str(queryPage) === "job-not-found" || arr(queryPage).some((part) => part === "job-not-found")
  );
}

interface PayOf {
  compensation: Money[];
  payPlanAmount?: number;
  compensationPlan?: string;
}

function payOf(details: (key: string) => unknown): PayOf {
  const plan = obj(details("payPlanData"));
  const currency = str(obj(plan.currencyReference).currencyId);
  const planFrequency = named(plan.frequency);
  const payFrequency = str(details("payFrequency"));
  const frequency = planFrequency ?? payFrequency;
  const interval =
    frequency === "Hourly" ? "hour" : frequency === "Annual" ? "year" : ("unknown" as const);
  const planAmount = num(plan.amount);
  const compensationPlan = str(obj(plan.compensationPlanId).value);
  const out: Money[] = [];
  for (const range of arr(details("payRange")).map(obj)) {
    const min = num(range.min);
    const max = num(range.max);
    const region = str(range.location);
    if (min === undefined && max === undefined) continue;
    out.push({
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(currency ? { currency } : {}),
      ...(region ? { region } : {}),
      interval,
      component: "base",
    });
  }
  return {
    compensation: out,
    ...(planAmount !== undefined ? { payPlanAmount: planAmount } : {}),
    ...(compensationPlan ? { compensationPlan } : {}),
  };
}

interface PlaceOf {
  present: boolean;
  location: {
    text: string;
    hints: { city?: string; region?: string; country?: string; countryCode?: string };
  };
  details: JsonObject;
}

function placeOf(value: unknown): PlaceOf {
  const place = obj(value);
  const city = str(place.city);
  const region = str(place.stateCode);
  const country = str(place.country);
  const countryCode = str(place.countryCode);
  const storeNumber = str(place.storeNumber);
  const name = str(place.locationName);
  const address = str(place.address);
  const postalCode = str(place.postalCode);
  const storeType = str(obj(place.storeType).description);
  return {
    present: Boolean(city || region),
    location: {
      text: [address ?? name, city, region, postalCode, countryCode].filter(Boolean).join(", "),
      hints: { city, region, country, countryCode },
    },
    details: definedOnly({
      storeNumber,
      name: name && name !== address ? name : undefined,
      storeType,
    }),
  };
}

/** Duplicate ids/labels, internal workflow/location ids, UI flags and store metadata beyond the lean extras. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.url",
  "detail.jobDetails.active",
  "detail.jobDetails.countryCode",
  "detail.jobDetails.jobPostingId",
  "detail.jobDetails.jobSelectionId",
  "detail.jobDetails.sc",
  "detail.jobDetails.assessmentId",
  "detail.jobDetails.questionnaires.*",
  "detail.jobDetails.jobPostingSiteId.*",
  "detail.jobDetails.requisitionStatus.id",
  "detail.jobDetails.jobProfile.id",
  "detail.jobDetails.businessSegment.id",
  "detail.jobDetails.positionWorkerType.id",
  "detail.jobDetails.jobType.id",
  "detail.jobDetails.source",
  "detail.jobDetails.employmentTypes[].id",
  "detail.jobDetails.payRange[].code",
  "detail.jobDetails.payPlanData.compensationPlanId.wid",
  "detail.jobDetails.payPlanData.currencyReference.currencyNumericCode",
  "detail.jobDetails.payPlanData.frequency.wid",
  "detail.jobDetails.primaryLocation.id",
  "detail.jobDetails.primaryLocation.locationId",
  "detail.jobDetails.primaryLocation.county",
  "detail.jobDetails.primaryLocation.state",
  "detail.jobDetails.primaryLocation.latitude",
  "detail.jobDetails.primaryLocation.longitude",
  "detail.jobDetails.primaryLocation.banner.code",
  "detail.jobDetails.primaryLocation.banner.description",
  "detail.jobDetails.primaryLocation.storeType.code",
  "detail.jobDetails.additionalLocations[].id",
  "detail.jobDetails.additionalLocations[].locationId",
  "detail.jobDetails.additionalLocations[].county",
  "detail.jobDetails.additionalLocations[].state",
  "detail.jobDetails.additionalLocations[].latitude",
  "detail.jobDetails.additionalLocations[].longitude",
  "detail.jobDetails.additionalLocations[].banner.code",
  "detail.jobDetails.additionalLocations[].banner.description",
  "detail.jobDetails.additionalLocations[].storeType.code",
  "detail.jobDetails.workgroup",
  "detail.jobDetails.qualJobListings",
  "detail.jobDetails.organizationData.company.wid",
  "detail.jobDetails.organizationData.costCenter.wid",
  "detail.jobDetails.organizationData.customOrganization[].wid",
  "detail.jobDetails.organizationData.customOrganization[].value",
] as const;

export const walmart: Platform = {
  id: "walmart",
  version: 4,
  hosts: ["careers.walmart.com"],
  validate(source) {
    if (source.key !== "walmart")
      throw new Error(`Walmart source key must be walmart: ${source.key}`);
  },

  async *list(_source, ctx) {
    const xml = (await ctx.http.getText(SITEMAP)).data;
    if (!xml.includes("<urlset")) throw new SchemaError("Walmart sitemap is not a urlset");
    const seen = new Set<string>();
    for (const match of xml.matchAll(JOB_URL)) {
      const id = match[1] as string;
      if (seen.has(id)) continue;
      seen.add(id);
      yield { id, listing: { id, url: `${HOST}/us/en/jobs/${id}` } } satisfies RawPosting;
      if (seen.size >= ctx.maxPostings) {
        ctx.record({ code: "budget", message: `Stopped at ${ctx.maxPostings} postings` });
        return { complete: false, emptyIsAuthoritative: false };
      }
    }
    // The sitemap is a snapshot; a closed requisition leaves it. An empty one proves nothing.
    return { complete: true, emptyIsAuthoritative: false };
  },

  async detail(_source, posting, ctx) {
    const html = (await ctx.http.getText(`${HOST}/us/en/jobs/${posting.id}`)).data;
    // An expired id answers 307 to /us/en/job-not-found, which renders a Next page without jobDetails. The sitemap
    // keeps listing those ids for a while, so this is the common case for a closed requisition, not a broken page.
    const gone = () => new PostingGone(`Walmart job ${posting.id} is gone (job-not-found)`);
    const raw = NEXT_DATA.exec(html)?.[1];
    if (!raw) throw new SchemaError(`Walmart job ${posting.id} page without __NEXT_DATA__`);
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new SchemaError(`Walmart job ${posting.id} __NEXT_DATA__ is not JSON`);
    }
    const page = obj(obj(obj(data).props).pageProps);
    if (!isObject(page.jobDetails)) {
      if (isNotFoundPage(data)) throw gone();
      throw new SchemaError(`Walmart job ${posting.id} page without jobDetails`);
    }
    return { jobDetails: page.jobDetails } as JsonObject;
  },

  map({ id: postingId, detail }) {
    const root = lookup(detail);
    const d = lookup(root("jobDetails"));
    const primary = placeOf(d("primaryLocation"));
    const additional = arr(d("additionalLocations")).map(placeOf);
    const places = [primary, ...additional].filter((entry) => entry.present);
    const extras: JsonObject = {};
    const put = (key: string, value: Json | undefined) => {
      if (value !== undefined) extras[key] = value;
    };

    const status = obj(d("requisitionStatus"));
    const profile = obj(d("jobProfile"));
    const segment = obj(d("businessSegment"));
    const workerType = obj(d("positionWorkerType"));
    const jobType = obj(d("jobType"));
    put("brand", str(d("brand")));
    put("populationType", str(d("populationType")));
    put("requisitionStatus", str(status.value));
    put("jobProfile", str(profile.value));
    put("businessSegment", str(segment.value));
    const workerTypeValue = str(workerType.value);
    const jobTypeValue = str(jobType.value);
    put("workerType", workerTypeValue ?? jobTypeValue);
    put("positionAvailable", str(d("positionAvailable")) ?? num(d("positionAvailable")));

    const minimumQualification = qualificationSection(
      "Minimum qualifications",
      d("minimumQualification"),
    );
    const preferredQualification = qualificationSection(
      "Preferred qualifications",
      d("preferredQualification"),
    );
    put("profileMapping", d("profileMapping") as Json | undefined);

    const organization = obj(d("organizationData"));
    const company = obj(organization.company);
    const costCenter = obj(organization.costCenter);
    const companyNames = descriptions(company.description);
    const costCenterNames = descriptions(costCenter.description);
    const companyCode = str(company.value);
    const costCenterCode = str(costCenter.value);
    const organizationExtras = definedOnly({
      companyCode: companyNames.length === 0 ? companyCode : undefined,
      companyName: companyNames.length === 1 ? (companyNames[0] as string) : undefined,
      companyNames: companyNames.length > 1 ? companyNames : undefined,
      costCenter: costCenterNames.length === 0 ? costCenterCode : undefined,
      costCenterName: costCenterNames.length === 1 ? (costCenterNames[0] as string) : undefined,
      costCenterNames: costCenterNames.length > 1 ? costCenterNames : undefined,
    });
    if (Object.keys(organizationExtras).length > 0) extras.organization = organizationExtras;

    put("recruitingStartDate", str(d("recruitingStartDate")));
    put("createdAt", str(d("createdAt")));
    put("shifts", namedEntries(d("shifts")));
    put("teamingShifts", namedEntries(d("teamingShifts")));
    put("cpShifts", namedEntries(d("cpShifts")));
    put("workShift", namedEntry(d("workShift")));
    const locationDetails = places
      .map((entry) => entry.details)
      .filter((entry) => Object.keys(entry).length > 0);
    if (locationDetails.length > 0) extras.locationDetails = locationDetails;

    const pays = payOf(d);
    put("payPlanAmount", pays.payPlanAmount);
    put("compensationPlan", pays.compensationPlan);

    const jobPostingTitle = str(d("jobPostingTitle"));
    const title = str(d("title"));
    const jobPostingDescription = d("jobPostingDescription");
    const description = d("description");
    const descriptionSummary = d("descriptionSummary");
    const additionalDescription = d("additionalDescription");
    const employmentType = str(obj(arr(d("employmentTypes")).map(obj)[0]).value);
    const url = `${HOST}/us/en/jobs/${postingId}`;
    return {
      postingId,
      title: jobPostingTitle ?? title ?? "",
      url,
      applyUrl: url,
      description: describe(
        description ?? jobPostingDescription,
        descriptionSummary,
        additionalDescription,
        minimumQualification,
        preferredQualification,
      ),
      locations: locations(places.map((entry) => entry.location)),
      employmentType,
      requisitionId: str(d("jobId")),
      postedAt: str(d("jobPostingStartDate")),
      updatedAt: str(d("effectiveDate")),
      compensation: pays.compensation,
      experience: [],
      extras,
    };
  },
};
