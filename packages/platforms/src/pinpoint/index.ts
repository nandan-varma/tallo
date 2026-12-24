import type { Money, PayInterval, Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { id, num, obj, str } from "@tallo/contracts";
import {
  COMMON_WORK_MODES,
  describe,
  htmlText,
  locations,
  requireKey,
  rows,
  workModeOf,
} from "../kit.ts";

const INTERVALS: Record<string, PayInterval> = {
  year: "year",
  annual: "year",
  month: "month",
  week: "week",
  day: "day",
  hour: "hour",
};

/** Pinpoint's `workplace_type` values. */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
};

/** The ad sections the board states, in page order, each with the header the employer chose. */
const SECTIONS = ["description", "key_responsibilities", "skills_knowledge_expertise", "benefits"];

export const requestHosts = (source: SourceConfig): string[] => [`${source.key}.pinpointhq.com`];

export const pinpoint: Platform = {
  id: "pinpoint",
  version: 4,
  hosts: ["*.pinpointhq.com"],
  validate: (source) => requireKey(source, /^[a-z0-9][a-z0-9-]*$/),

  /** One request returns every posting with its full ad. */
  async *list(source, ctx) {
    const { data } = await ctx.http.getJson(`https://${requestHosts(source)[0]}/postings.json`);
    for (const job of rows(obj(data).data, "data")) yield { id: id(job.id) ?? "", listing: job };
    // An unknown tenant answers 404 (an error), so an empty answer means no openings.
    return { complete: true, emptyIsAuthoritative: true };
  },

  map({ id: postingId, listing }) {
    const j = obj(listing);
    const job = obj(j.job);
    const loc = obj(j.location);
    const html = SECTIONS.flatMap((key) => {
      const body = str(j[key]);
      const header = str(j[`${key}_header`]);
      if (!body) return [];
      return [`${header ? `<h3>${htmlText(header)}</h3>` : ""}${body}`];
    });
    const min = num(j.compensation_minimum);
    const max = num(j.compensation_maximum);
    const compensation: Money[] =
      j.compensation_visible !== false &&
      (min !== undefined || max !== undefined || str(j.compensation))
        ? [
            {
              min,
              max,
              currency: str(j.compensation_currency),
              interval: INTERVALS[str(j.compensation_frequency)?.toLowerCase() ?? ""] ?? "unknown",
              component: "base",
              text: str(j.compensation),
            },
          ]
        : [];
    const group = obj(job.structure_custom_group_one);
    const employmentCode = str(j.employment_type);
    const employmentText = str(j.employment_type_text);
    const workplaceText = str(j.workplace_type_text);
    const streetAddress = str(loc.street_address);
    const postalCode = str(loc.postal_code);
    return {
      postingId,
      title: str(j.title) ?? "",
      url: str(j.url),
      description: describe(...html),
      locations: locations([
        {
          text: loc.name,
          hints: { city: str(loc.city), region: str(loc.province) },
        },
      ]),
      workMode: workModeOf(j.workplace_type, WORK_MODES),
      department: str(obj(job.department).name),
      team: str(obj(job.division).name),
      employmentType: employmentText ?? employmentCode,
      requisitionId: str(job.requisition_id),
      expiresAt: str(j.deadline_at),
      compensation,
      experience: [],
      extras: {
        ...(str(group.name) ? { customGroup: str(group.name) } : {}),
        ...(str(group.title) ? { customGroupTitle: str(group.title) } : {}),
        ...(str(j.reporting_to) ? { reportingTo: str(j.reporting_to) } : {}),
        ...(str(j.workplace_type) ? { workplaceType: str(j.workplace_type) } : {}),
        ...(workplaceText ? { workplaceTypeText: workplaceText } : {}),
        ...(employmentCode ? { employmentTypeCode: employmentCode } : {}),
        ...(streetAddress || postalCode
          ? {
              locationDetails: [
                {
                  ...(str(loc.name) ? { location: str(loc.name) } : {}),
                  ...(streetAddress ? { streetAddress } : {}),
                  ...(postalCode ? { postalCode } : {}),
                },
              ],
            }
          : {}),
      },
    };
  },
};

/** Source fields intentionally ignored: internal ids and the path duplicate of the stored URL. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.path",
  "listing.job.id",
  "listing.job.department.id",
  "listing.job.division.id",
  "listing.job.structure_custom_group_one.id",
  "listing.location.id",
];
