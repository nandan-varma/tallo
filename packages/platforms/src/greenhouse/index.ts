import type { Money, Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { arr, id, obj, str } from "@tallo/contracts";
import {
  COMMON_WORK_MODES,
  conditional,
  describeEscaped,
  locations,
  lookup,
  notModified,
  pairs,
  requireKey,
  rows,
  workModeOf,
} from "../kit.ts";

const HOST = "boards-api.greenhouse.io";
const EU_HOST = "boards-api.eu.greenhouse.io";
const hostOf = (s: SourceConfig) => (s.params.region === "eu" ? EU_HOST : HOST);
export const requestHosts = (s: SourceConfig): string[] => [hostOf(s)];
const base = (s: SourceConfig) => `https://${hostOf(s)}/v1/boards/${s.key}/jobs`;

/**
 * Pay ranges are cents with a titled label. The interval is the exact label table read from stored
 * live `pay_input_ranges[].title` values; labels not in this table are unknown, never guessed from
 * the amount or from words inside a longer label.
 */
const PAY_INTERVALS: Readonly<Record<string, Money["interval"]>> = {
  "a reasonable estimate of the base hourly rate for this role is (per hour):": "hour",
  "annual anticipated base salary range": "year",
  "annual base compensation": "year",
  "annual base pay range": "year",
  "annual base salary": "year",
  "annual base salary range": "year",
  "annual base salary range (excluding bonus):": "year",
  "annual base salary range (excluding equity and bonus):": "year",
  "annual base salary range:": "year",
  "annual cash compensation range:": "year",
  "annual expected pay range": "year",
  "annual on target earnings": "year",
  "annual on target earnings range": "year",
  "annual ote salary": "year",
  "annual range": "year",
  "annual salary": "year",
  "annual salary + benefits + equity (if applicable) + bonus (if applicable)": "year",
  "annual salary range": "year",
  "annual salary range (ranges may vary based on skills and experience)": "year",
  "annual salary:": "year",
  "anticipated annual salary range": "year",
  "base annual salary": "year",
  "base hourly pay": "hour",
  "base pay range (annual)": "year",
  "base pay range (hourly)": "hour",
  "bellevue, washington hourly rate": "hour",
  "brazil monthly pay range": "month",
  "british columbia annual salary range": "year",
  "ca annual base salary range": "year",
  "ca, co, nj, ny, and wa annual salary range": "year",
  "canada annual base pay hiring range": "year",
  "chicago annual pay range": "year",
  "colorado pay range (hourly)": "hour",
  "denver pay range: base salary/pay per year, plus 10% annual bonus at 100% of plan targets tied to company and  individual performance. offer will depend on location and level of job-related knowledge, skills, abilities, and experience.":
    "year",
  "des moines pay range: base salary/pay per year, plus 10% annual bonus at 100% of plan targets tied to company and  individual performance. offer will depend on location and level of job-related knowledge, skills, abilities, and experience.":
    "year",
  "estimate of total expected annual earnings:": "year",
  "estimated annual cash compensation (base + on-target commission):": "year",
  "estimated annual pay range": "year",
  "estimated hourly pay range": "hour",
  "eu base annual pay transparency range": "year",
  "france annual base pay hiring range": "year",
  "france annual pay range": "year",
  "germany annual base pay hiring range": "year",
  "hourly bachelors pay": "hour",
  "hourly base pay rate": "hour",
  "hourly base salary": "hour",
  "hourly compensation for this role is expected to be between:": "hour",
  "hourly expected pay range": "hour",
  "hourly masters pay": "hour",
  "hourly mba pay": "hour",
  "hourly pay range": "hour",
  "hourly pay range (ca only)": "hour",
  "hourly pay range for this position": "hour",
  "hourly pay range:": "hour",
  "hourly pay rate": "hour",
  "hourly pay rate range": "hour",
  "hourly pay rate:": "hour",
  "hourly pay:": "hour",
  "hourly phd pay": "hour",
  "hourly position - additional compensation eligible": "hour",
  "hourly range": "hour",
  "hourly range for this internship is:": "hour",
  "hourly range:": "hour",
  "hourly rate": "hour",
  "hourly rate in usd": "hour",
  "hourly rate range": "hour",
  "hourly rate:": "hour",
  "hourly salary": "hour",
  "hourly salary:": "hour",
  "hourly wage transparency": "hour",
  "il annual base salary range": "year",
  "illinois base annual pay transparency range": "year",
  "india annual pay range": "year",
  "ireland annual base pay hiring range": "year",
  "italy annual base pay hiring range": "year",
  "italy annual pay range": "year",
  "mexico monthly pay range": "month",
  "minnesota hourly range": "hour",
  "monthly salary range": "month",
  "new york annual pay range": "year",
  "ny annual base salary range": "year",
  "pay transparency for hourly teammates": "hour",
  "per hour": "hour",
  "poland monthly pay range": "month",
  "remote (us-only) pay range: base salary/pay per year, plus 10% annual bonus at 100% of plan targets tied to company and  individual performance. offer will depend on location and level of job-related knowledge, skills, abilities, and experience.":
    "year",
  "remote base annual pay transparency range": "year",
  "salary range (annual brutto)": "year",
  "salary range - gross per month (ranges may vary based on skills and experience)": "month",
  "salary range: total compensation goes beyond base salary, it also includes a new hire equity grant, annual performance-based equity, and other rewards that recognize your impact and contribution.":
    "year",
  "sf bay area hourly rate": "hour",
  "spain annual pay range": "year",
  "starting annual salary range:": "year",
  "starting hourly pay range:": "hour",
  "target hourly range:": "hour",
  "the annual base pay range for this role is between:": "year",
  "the annual base pay range for this role is:": "year",
  "the annual base salary hiring range is:": "year",
  "the annual base salary range for this position for candidates located in california (excluding san francisco bay area), colorado, illinois, new york, and washington is between:":
    "year",
  "the annual base salary range for this position for candidates located in canada is between:":
    "year",
  "the annual base salary range for this position for candidates located in ireland is between:":
    "year",
  "the annual base salary range for this position for candidates located in the san francisco bay area is between:":
    "year",
  "the annual base salary range for this position is": "year",
  "the annual base salary range is:": "year",
  "the annual gross base pay for this role is": "year",
  "the annual gross salary range for this position is:": "year",
  "the annual ote range for this position for candidates located in california (excluding san francisco bay area), colorado, illinois, new york, and washington is between:":
    "year",
  "the annual pay range for this role is:": "year",
  "the anticipated annual base salary range for this role is:": "year",
  "the estimated base pay range for this role is listed below, this is an hourly rate.": "hour",
  "the estimated base pay range per hour for this role is:": "hour",
  "the estimated hourly compensation range for this role is:": "hour",
  "the expected annual salary range for this role is": "year",
  "the expected gross annual base salary for this role is": "year",
  "the hourly base pay range for this role is:": "hour",
  "the hourly pay range is:": "hour",
  "the hourly rate for this role is": "hour",
  "the hourly rate of base pay for this role is:": "hour",
  "the monthly base pay range for this role is:": "month",
  "the reasonably estimated yearly salary for this role at datadog is:": "year",
  "the weekly pay range for this role is:": "week",
  "toronto annual base salary range": "year",
  "total compensation pay range (annual salary):": "year",
  "united kingdom annual pay range": "year",
  "united states annual on target earnings": "year",
  "us annual base salary range for this full-time position:": "year",
  "us hourly range": "hour",
  "us hourly range for this full-time position:": "hour",
  "us, ca, irvine - annually": "year",
  "us, ca, los angeles - annually": "year",
  "us, ca, san francisco - annually": "year",
  "us, ny, new york - annually": "year",
  "us, wa, seattle - annually": "year",
  "usa annual base pay hiring range": "year",
  "virginia (hourly)": "hour",
  "virginia base annual pay transparency range": "year",
  "virginia pay range (hourly)": "hour",
  "washington pay range (hourly)": "hour",
  "washington state base annual pay transparency range": "year",
  "washington, dc base annual pay transparency range": "year",
  "weekly pay": "week",
  "yearly pay:": "year",
  "【base salary per annum】:": "year",
};

function pay(ranges: unknown): Money[] {
  return arr(ranges).flatMap((r) => {
    const { min_cents, max_cents, currency_type, title } = obj(r);
    const min = typeof min_cents === "number" ? min_cents / 100 : undefined;
    const max = typeof max_cents === "number" ? max_cents / 100 : undefined;
    if (min === undefined && max === undefined) return [];
    const label = str(title) ?? "";
    const interval = PAY_INTERVALS[label.trim().toLowerCase()] ?? "unknown";
    return [
      {
        min,
        max,
        currency: str(currency_type),
        interval,
        component: "base" as const,
        text: label || undefined,
      },
    ];
  });
}

/** Greenhouse metadata work-mode labels from stored live rows (exact, lowercased). */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
  "onsite 5 days": "onsite",
  "onsite 4 days": "onsite",
  "collectibles onsite 5 days": "onsite",
  "office based": "onsite",
  "client site": "onsite",
  "hybrid (only available in md, pa, washington dc, wv, va, tn, tx, nc, sc, ga, fl)": "hybrid",
  "remote (only available in md, pa, washington dc, wv, va, tn, tx, nc, sc, ga, fl)": "remote",
};

/** Some boards fill `requisition_id` with a placeholder instead of an id; that states nothing. */
function requisitionId(value: unknown): string | undefined {
  const text = str(value)?.trim();
  if (!text || /^see opening id$/i.test(text)) return undefined;
  return text;
}

/** Source fields deliberately not stored: UI/legal flags, consent config, internal ids and HTML pay blurbs. */
export const IGNORED_FIELDS = [
  "ai_disclaimer",
  "ai_opt_out_request_url",
  "include_ai_disclaimer",
  "data_compliance[].type",
  "data_compliance[].requires_consent",
  "data_compliance[].requires_processing_consent",
  "data_compliance[].requires_retention_consent",
  "data_compliance[].retention_period",
  "data_compliance[].demographic_data_consent_applies",
  "departments[].id",
  "departments[].parent_id",
  "offices[].id",
  "offices[].parent_id",
  "offices[].child_ids[]",
  "metadata[].id",
  "metadata[].value_type",
  "pay_input_ranges[].blurb",
  "id",
] as const;

export const greenhouse: Platform = {
  id: "greenhouse",
  version: 5,
  hosts: ["boards-api.greenhouse.io", "boards-api.eu.greenhouse.io"],
  validate: (source) => requireKey(source),

  async *list(source, ctx) {
    const res = await conditional(ctx, `${base(source)}?content=true&pay_transparency=true`);
    if (res.status === 304) return notModified(ctx);
    for (const job of rows(obj(res.data).jobs, "jobs"))
      yield { id: id(job.id) ?? "", listing: job };
    return {
      complete: true,
      emptyIsAuthoritative: true,
      ...(res.etag ? { validator: res.etag } : {}),
    };
  },

  map({ id: postingId, listing }) {
    const j = lookup(listing);
    const metadata = pairs(j("metadata"), "name", "value");
    const departments = arr(j("departments"))
      .map((d) => str(obj(d).name))
      .filter((n): n is string => !!n);
    const offices = arr(j("offices")).map((o) => {
      const location = str(obj(o).location);
      const name = str(obj(o).name);
      return location ?? name;
    });
    const place = str(obj(j("location")).name);
    return {
      postingId,
      title: str(j("title")) ?? "",
      url: str(j("absolute_url")),
      applyUrl: str(j("absolute_url")),
      description: describeEscaped(j("content")),
      locations: locations([{ text: place }, ...offices.map((text) => ({ text }))]),
      workMode:
        workModeOf(metadata["Workplace Type"], WORK_MODES) ??
        workModeOf(metadata["Work Type"], WORK_MODES) ??
        workModeOf(metadata["Location Type"], WORK_MODES),
      department: departments[0],
      employmentType: str(metadata["Employment Type"]) ?? str(metadata["Job Type"]),
      requisitionId: requisitionId(j("requisition_id")),
      postedAt: str(j("first_published")),
      updatedAt: str(j("updated_at")),
      expiresAt: str(j("application_deadline")),
      compensation: pay(j("pay_input_ranges")),
      experience: [],
      extras: {
        ...(str(j("company_name")) ? { companyName: str(j("company_name")) } : {}),
        departments,
        ...(Object.keys(metadata).length ? { metadata } : {}),
        ...(j("education") ? { education: j("education") } : {}),
        ...(j("language") ? { language: j("language") } : {}),
        ...(j("internal_job_id") ? { internalJobId: j("internal_job_id") } : {}),
      },
    };
  },
};
