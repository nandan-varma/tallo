import type { Money, Platform, SourceConfig } from "@tallo/contracts";
import { arr, id, obj, str } from "@tallo/contracts";
import {
  conditional,
  describe,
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
 * Pay ranges are cents with a free-text title ("Annual Salary:"). The interval is what the title states;
 * without one it is unknown, never guessed from the amount.
 */
function pay(ranges: unknown): Money[] {
  return arr(ranges).flatMap((r) => {
    const { min_cents, max_cents, currency_type, title } = obj(r);
    const min = typeof min_cents === "number" ? min_cents / 100 : undefined;
    const max = typeof max_cents === "number" ? max_cents / 100 : undefined;
    if (min === undefined && max === undefined) return [];
    const label = str(title) ?? "";
    const interval = /hour/i.test(label) ? "hour" : /annual|year/i.test(label) ? "year" : "unknown";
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

/** Some boards fill `requisition_id` with a placeholder instead of an id; that states nothing. */
function requisitionId(value: unknown): string | undefined {
  const text = str(value)?.trim();
  if (!text || /^see opening id$/i.test(text)) return undefined;
  return text;
}

export const greenhouse: Platform = {
  id: "greenhouse",
  version: 3,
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
    const offices = arr(j("offices")).map((o) => str(obj(o).location) ?? str(obj(o).name));
    const place = str(obj(j("location")).name);
    return {
      postingId,
      title: str(j("title")) ?? "",
      url: str(j("absolute_url")),
      applyUrl: str(j("absolute_url")),
      description: describe(j("content")),
      locations: locations([{ text: place }, ...offices.map((text) => ({ text }))]),
      workMode:
        workModeOf(metadata["Workplace Type"]) ??
        workModeOf(metadata["Work Type"]) ??
        workModeOf(metadata["Location Type"]),
      department: departments[0],
      employmentType: str(metadata["Employment Type"]) ?? str(metadata["Job Type"]),
      requisitionId: requisitionId(j("requisition_id")),
      postedAt: str(j("first_published")),
      updatedAt: str(j("updated_at")),
      expiresAt: str(j("application_deadline")),
      compensation: pay(j("pay_input_ranges")),
      experience: [],
      extras: {
        departments,
        ...(Object.keys(metadata).length ? { metadata } : {}),
        ...(j("education") ? { education: j("education") } : {}),
        ...(j("language") ? { language: j("language") } : {}),
        ...(j("internal_job_id") ? { internalJobId: j("internal_job_id") } : {}),
      },
    };
  },
};
