import type { Money, PayInterval, Platform, RawPosting } from "@tallo/contracts";
import { arr, id, num, obj, str } from "@tallo/contracts";
import { describe, locations, lookup, PostingGone, pairs, requireKey, rows } from "../kit.ts";

const API = "https://api.smartrecruiters.com/v1/companies";
const PAGE = 100;
const SECTIONS = [
  "companyDescription",
  "jobDescription",
  "qualifications",
  "additionalInformation",
];
const PERIODS: Readonly<Record<string, PayInterval>> = {
  YEARLY: "year",
  MONTHLY: "month",
  WEEKLY: "week",
  DAILY: "day",
  HOURLY: "hour",
};

function compensation(value: unknown): Money[] {
  const c = obj(value);
  const min = num(c.min);
  const max = num(c.max);
  if (min === undefined && max === undefined) return [];
  const currency = str(c.currency);
  return [
    {
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(currency ? { currency } : {}),
      interval: PERIODS[(str(c.period) ?? "").toUpperCase()] ?? "unknown",
      component: "base",
    },
  ];
}

/** Internal ids, recruiter personal data, display labels, workflow flags and duplicate URLs. */
export const IGNORED_FIELDS = [
  "id",
  "uuid",
  "jobAdId",
  "jobId",
  "ref",
  "referralUrl",
  "visibility",
  "active",
  "defaultJobAd",
  "company.identifier",
  "creator.name",
  "creator.avatarUrl",
  "language.label",
  "language.labelNative",
  "department.id",
  "function.id",
  "industry.id",
  "experienceLevel.id",
  "typeOfEmployment.id",
  "customField[].fieldId",
  "customField[].valueId",
] as const;

export const smartrecruiters: Platform = {
  id: "smartrecruiters",
  version: 5,
  hosts: ["api.smartrecruiters.com"],
  validate: (source) => requireKey(source),

  async *list(source, ctx) {
    let received = 0;
    let total = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset < total; offset += PAGE) {
      const { data } = await ctx.http.getJson(
        `${API}/${source.key}/postings?limit=${PAGE}&offset=${offset}`,
      );
      const page = rows(obj(data).content, "content");
      total = num(obj(data).totalFound) ?? offset + page.length;
      received += page.length;
      for (const job of page) yield { id: id(job.id) ?? "", listing: job } satisfies RawPosting;
      if (page.length === 0) break;
    }
    // An empty or short page before `totalFound` is reached means rows were missed: never close on it.
    // Unknown companies answer 200 with totalFound 0.
    return { complete: received >= total, emptyIsAuthoritative: false };
  },

  /** The listing is thin; the job ad sections only exist on the posting endpoint. */
  async detail(source, posting, ctx) {
    try {
      return (
        await ctx.http.getJson(`${API}/${source.key}/postings/${encodeURIComponent(posting.id)}`)
      ).data;
    } catch (error) {
      // A posting withdrawn after the listing was read answers 404 (RESOURCE_NOT_FOUND) while the company's
      // listing still answers: it leaves the listing and closes by absence, not a failed board.
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`SmartRecruiters posting ${posting.id} is gone (404)`);
      throw error;
    }
  },

  map({ id: postingId, listing, detail }) {
    const j = lookup(detail, listing);
    const sections = obj(obj(j("jobAd")).sections);
    const loc = obj(j("location"));
    const remote = loc.remote === true;
    const hybrid = loc.hybrid === true;
    const company = obj(j("company"));
    const html = SECTIONS.flatMap((key) => {
      const section = obj(sections[key]);
      const text = str(section.text);
      const title = str(section.title);
      return text ? [`<h3>${title ?? ""}</h3>${text}`] : [];
    });
    const companyName = str(company.name);
    const locationAddress = str(loc.address);
    const locationPostalCode = str(loc.postalCode);
    const experienceLevel = str(obj(j("experienceLevel")).label);
    const industry = str(obj(j("industry")).label);
    const language = str(obj(j("language")).code);
    return {
      postingId,
      title: str(j("name")) ?? "",
      url: str(j("postingUrl")),
      applyUrl: str(j("applyUrl")),
      description: describe(...html),
      locations: locations([
        {
          text: loc.fullLocation ?? loc.city,
          hints: {
            city: str(loc.city),
            region: str(loc.region),
            countryCode: str(loc.country),
            remote: remote || undefined,
          },
        },
      ]),
      workMode: remote === hybrid ? undefined : remote ? "remote" : "hybrid",
      department: str(obj(j("department")).label),
      team: str(obj(j("function")).label),
      employmentType: str(obj(j("typeOfEmployment")).label),
      requisitionId: str(j("refNumber")),
      postedAt: str(j("releasedDate")),
      expiresAt: str(j("unpublishOn")),
      compensation: compensation(j("compensation")),
      experience: [],
      extras: {
        ...(companyName ? { companyName } : {}),
        ...(locationAddress ? { locationAddress } : {}),
        ...(locationPostalCode ? { locationPostalCode } : {}),
        ...(experienceLevel ? { experienceLevel } : {}),
        ...(industry ? { industry } : {}),
        ...(arr(j("customField")).length
          ? { customFields: pairs(j("customField"), "fieldLabel", "valueLabel") }
          : {}),
        ...(language ? { language } : {}),
      },
    };
  },
};
