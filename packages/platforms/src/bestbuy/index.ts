import type {
  Json,
  Money,
  PayInterval,
  Platform,
  RawPosting,
  SourceConfig,
} from "@tallo/contracts";
import { arr, obj, str } from "@tallo/contracts";
import {
  captureGroups,
  definedOnly,
  describe,
  locations,
  lookup,
  PostingGone,
  SchemaError,
  stated,
  uniqueWithinBudget,
} from "../kit.ts";

/**
 * Best Buy careers (`jobs.bestbuy.com/bby`), a ServiceNow Service Portal that renders in the browser.
 * robots.txt allows everything and names the sitemap (`bestbuy.service-now.com/api/93622/seo/sitemap`), which
 * lists every posting page (`/bby?id=job_details&req_id=<id>`) with a `lastmod`; it held 1,424 postings on
 * 2026-11-22, the same count the portal's own search reports. The portal fills a job page from
 * `GET /api/now/sp/page?id=job_details&req_id=<id>`, which answers anonymously without a session; its
 * `job_details` widget carries the posting under `data.job`. The widget's search call needs a session cookie and
 * token, which the collector's `Http` cannot carry, so the sitemap is the listing.
 *
 * Source key = `jobs.bestbuy.com`. A requisition that is gone answers 200 with an empty `job`.
 */
const HOST = "jobs.bestbuy.com";
const SITEMAP_HOST = "bestbuy.service-now.com";
const HOSTS = [HOST, SITEMAP_HOST];
const SITEMAP = `https://${SITEMAP_HOST}/api/93622/seo/sitemap`;
export const requestHosts = (_source: SourceConfig): string[] => [HOST, SITEMAP_HOST];
const PORTAL = "c5f6902e1b91b850b4c011f18c4bcbf5";
const JOB_URL =
  /<loc>https:\/\/jobs\.bestbuy\.com\/bby\?id=job_details&amp;req_id=([A-Za-z0-9_-]{1,40})<\/loc>(?:\s*<lastmod>([^<]*)<\/lastmod>)?/g;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pageUrl = (id: string) =>
  `https://${HOST}/bby?id=job_details&req_id=${encodeURIComponent(id)}`;

/** `21-Nov-2026` as the ISO date the source states; anything else is not a date we know. */
function isoDate(value: unknown): string | undefined {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(str(value) ?? "");
  const month = MONTHS.indexOf(match?.[2] ?? "");
  if (!match || month < 0) return undefined;
  return `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1]?.padStart(2, "0")}`;
}

/** The `job` record of the page's job widget (`containers[0].rows[0].columns[0].widgets[0]`). */
function jobOf(page: Json): Json {
  let node: Json | undefined = obj(page).result;
  for (const key of [
    "containers",
    0,
    "rows",
    0,
    "columns",
    0,
    "widgets",
    0,
    "widget",
    "data",
    "job",
  ])
    node = typeof key === "number" ? arr(node)[key] : obj(node)[key];
  if (node === undefined) throw new SchemaError("Best Buy job page without a job widget");
  return node;
}

/** Every posting of the sitemap with its `lastmod` (the change marker), when it states one. */
function* sitemapPostings(xml: string): Generator<RawPosting> {
  for (const [id = "", lastmod = ""] of captureGroups(JOB_URL, xml)) {
    yield { id, listing: definedOnly({ id, url: pageUrl(id), lastmod: lastmod || undefined }) };
  }
}

/** The source's own `pay_range` label suffix ("$16 - $20.8 /hr"), exact vocabulary only. */
const PAY_INTERVALS: Readonly<Record<string, PayInterval>> = {
  hr: "hour",
};

function payInterval(range: unknown): PayInterval {
  const text = str(range);
  if (!text) return "unknown";
  const slash = text.lastIndexOf("/");
  if (slash < 0) return "unknown";
  return (
    PAY_INTERVALS[
      text
        .slice(slash + 1)
        .trim()
        .toLowerCase()
    ] ?? "unknown"
  );
}

/** Duplicate ids/markers, internal ids and UI embed slots. */
export const IGNORED_FIELDS = [
  "listing.id",
  "listing.lastmod",
  "detail.job.sys_id",
  "detail.job.fco",
  "detail.job.video_embed",
] as const;

export const bestbuy: Platform = {
  id: "bestbuy",
  version: 3,
  hosts: HOSTS,
  validate(source) {
    if (source.key !== HOST) throw new Error(`Best Buy source key must be ${HOST}: ${source.key}`);
  },

  async *list(_source, ctx) {
    const xml = (await ctx.http.getText(SITEMAP)).data;
    if (!xml.includes("<urlset")) throw new SchemaError("Best Buy sitemap is not a urlset");
    // The sitemap was read to its end; an empty one proves nothing.
    const { complete } = yield* uniqueWithinBudget(sitemapPostings(xml), ctx);
    return { complete, emptyIsAuthoritative: false };
  },

  /** Only the posting record is kept: the rest of the page response is portal chrome (menus, banners). */
  async detail(_source, posting, ctx) {
    const id = encodeURIComponent(posting.id);
    const request = encodeURIComponent(`/bby?id=job_details&req_id=${posting.id}`);
    const { data } = await ctx.http.getJson(
      `https://${HOST}/api/now/sp/page?id=job_details&req_id=${id}&portal_id=${PORTAL}&request_uri=${request}`,
    );
    const job = jobOf(data);
    if (!str(obj(job).auto_req_id)) throw new PostingGone(`Best Buy job ${posting.id} is gone`);
    return { job };
  },

  map({ id: postingId, listing, detail }) {
    const job = lookup(lookup(detail)("job"));
    const row = lookup(listing);
    const [address, city, state, country] = [
      stated(job("address")),
      stated(job("city")),
      stated(job("state")),
      stated(job("country")),
    ];
    const min = Number(job("pay_min"));
    const max = Number(job("pay_max"));
    const payCurrency = stated(job("pay_currency"));
    const payRange = job("pay_range");
    const compensation: Money[] =
      min > 0 || max > 0
        ? [
            {
              ...(min > 0 ? { min } : {}),
              ...(max > 0 ? { max } : {}),
              currency: payCurrency,
              // The source states the interval only inside its range label ("$16 - $20.8 /hr").
              interval: payInterval(payRange),
              component: "base" as const,
            },
          ]
        : [];
    const benefits = stated(job("benefits"));
    return {
      postingId,
      title: str(job("title")) ?? "",
      url: str(row("url")) ?? pageUrl(postingId),
      applyUrl: stated(job("job_link")),
      description: describe(
        job("job_description_dv"),
        benefits ? `<h3>Benefits</h3>${benefits}` : undefined,
      ),
      locations: locations([
        {
          text: [address, city, state, country].filter(Boolean).join(", "),
          hints: { city, region: state, country },
        },
      ]),
      department: stated(job("category")),
      employmentType: stated(job("type")),
      requisitionId: stated(job("auto_req_id")),
      updatedAt: isoDate(job("last_updated")),
      compensation,
      experience: [],
      extras: definedOnly({
        workerType: stated(job("worker_type")),
        experienceLevel: stated(job("experience")),
        site: stated(job("job_location")),
        remoteEligible: stated(job("remote_eligible")),
      }),
    };
  },
};
