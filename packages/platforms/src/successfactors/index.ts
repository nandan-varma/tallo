import type { Json, JsonObject, Platform, RawPosting, SourceConfig } from "@tallo/contracts";
import { arr, obj, str } from "@tallo/contracts";
import { parse } from "node-html-parser";
import {
  captureGroups,
  describe,
  locations,
  lookup,
  PostingGone,
  SchemaError,
  stated,
  uniqueWithinBudget,
} from "../kit.ts";

/**
 * SAP SuccessFactors career sites built with the Career Site Builder (the `rmkcdn.successfactors.com` pages).
 * robots.txt on these sites disallows only the apply, talent-community and service paths, so this reads what it
 * allows: the site's own `/sitemap.xml` (an XML urlset, or an RSS feed on some sites) lists every posting as
 * `/[tenant/]job/<slug>/<id>/`, and each job page carries the posting as schema.org microdata
 * (`itemtype=".../JobPosting"`) plus the site's labelled fields (`data-careersite-propertyid`).
 *
 * Source key = the site host, from a reviewed list: a new site means a new entry here after its robots.txt and
 * sitemap were read. The listing carries only ids and urls, so a changed posting is not re-fetched until
 * `version` is bumped (a detail cached under 30 days is re-mapped, not re-fetched).
 */
const HOSTS = [
  "careers.jetblue.com",
  "jobs.nexteraenergy.com",
  "jobs.exxonmobil.com",
  "jobs.deere.com",
  "careers.sap.com",
];

/** The text of each `<loc>` (urlset) or `<link>` (RSS) element. */
const URL_ELEMENT = /<(?:loc|link)>([^<]*)<\/(?:loc|link)>/g;
/** A job address ends `/job/<slug>/<id>`, with the slug one path segment. */
const JOB_PATH = /\/job\/[^/]+\/(\d{4,18})\/?$/;

const decode = (url: string) => url.replaceAll("&amp;", "&");

/** The posting's microdata and labelled fields, as the page states them. */
function parseJobPage(html: string, origin: string): JsonObject {
  const root = parse(html);
  // The microdata root, or the whole page when its wrapper did not survive parsing but the posting's own fields did.
  const posting =
    root.querySelector('[itemtype$="schema.org/JobPosting"]') ??
    (root.querySelector('[itemprop="title"]') ? root : undefined);
  if (!posting) throw new SchemaError("SuccessFactors job page without JobPosting microdata");
  const meta = (name: string) =>
    stated(posting.querySelector(`meta[itemprop="${name}"]`)?.getAttribute("content"));
  const properties: JsonObject = {};
  for (const el of posting.querySelectorAll("[data-careersite-propertyid]")) {
    const key = el.getAttribute("data-careersite-propertyid");
    if (!key || key === "title" || key === "description" || key in properties) continue;
    // Embedded <style>/<script> rules are page markup, not the field's text.
    for (const hidden of el.querySelectorAll("style, script")) hidden.remove();
    const value = stated(el.text.replace(/\s+/g, " ").trim());
    if (value) properties[key] = value;
  }
  const apply = posting.querySelector("a.apply")?.getAttribute("href");
  const addresses = posting.querySelectorAll('[itemprop="address"]').map((address) => ({
    city:
      stated(address.querySelector('meta[itemprop="addressLocality"]')?.getAttribute("content")) ??
      null,
    region:
      stated(address.querySelector('meta[itemprop="addressRegion"]')?.getAttribute("content")) ??
      null,
    postalCode:
      stated(address.querySelector('meta[itemprop="postalCode"]')?.getAttribute("content")) ?? null,
    country:
      stated(address.querySelector('meta[itemprop="addressCountry"]')?.getAttribute("content")) ??
      null,
    street:
      stated(address.querySelector('meta[itemprop="streetAddress"]')?.getAttribute("content")) ??
      null,
  }));
  return {
    title: stated(posting.querySelector('[itemprop="title"]')?.text.trim()) ?? null,
    descriptionHtml: posting.querySelector('[itemprop="description"]')?.innerHTML ?? null,
    datePosted: meta("datePosted") ?? null,
    validThrough: meta("validThrough") ?? null,
    organization: meta("hiringOrganization") ?? null,
    industry:
      stated(posting.querySelector('[itemprop="industry"]')?.text.replace(/\s+/g, " ").trim()) ??
      null,
    addresses,
    applyUrl: apply ? new URL(apply, origin).href : null,
    properties,
  };
}

const MONTHS: Record<string, number> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const DATE_POSTED = new RegExp(
  `^${WEEKDAY} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\\d{1,2}) (\\d{2}):(\\d{2}):(\\d{2}) UTC (\\d{4})$`,
);

/**
 * The date the page states ("Thu Oct 29 07:00:00 UTC 2026") in that exact format, as an ISO instant;
 * undefined when it is not that calendar date/time.
 */
function isoDate(value: unknown): string | undefined {
  const match = DATE_POSTED.exec(str(value) ?? "");
  if (!match) return undefined;
  const month = MONTHS[match[1] ?? ""];
  if (month === undefined) return undefined;
  const [day, hour, minute, second, year] = [
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  ];
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  )
    return undefined;
  return parsed.toISOString();
}

/** The postings a sitemap or feed lists for `host`, with the page url the site gave. */
function* sitemapPostings(xml: string, host: string): Generator<RawPosting> {
  for (const [text = ""] of captureGroups(URL_ELEMENT, xml)) {
    const url = decode(text.trim());
    if (!URL.canParse(url)) continue;
    const { host: siteHost, pathname } = new URL(url);
    const id = JOB_PATH.exec(pathname)?.[1];
    if (id && siteHost === host) yield { id, listing: { id, url } };
  }
}

export const requestHosts = (source: SourceConfig): string[] => [source.key];

export const successfactors: Platform = {
  id: "successfactors",
  version: 4,
  hosts: HOSTS,
  validate(source) {
    if (!HOSTS.includes(source.key))
      throw new Error(`Unknown SuccessFactors site: ${source.key} (one of ${HOSTS.join(", ")})`);
  },

  async *list(source, ctx) {
    const xml = (await ctx.http.getText(`https://${source.key}/sitemap.xml`)).data;
    if (!xml.includes("<urlset") && !xml.includes("<rss"))
      throw new SchemaError("SuccessFactors sitemap is neither a urlset nor an RSS feed");
    // The sitemap was read to its end (a failed read throws); an empty one proves nothing.
    const { complete } = yield* uniqueWithinBudget(sitemapPostings(xml, source.key), ctx);
    return { complete, emptyIsAuthoritative: false };
  },

  async detail(source, posting, ctx) {
    const url = str(obj(posting.listing).url);
    if (!url) throw new SchemaError("SuccessFactors listing without url");
    try {
      return parseJobPage((await ctx.http.getText(url)).data, `https://${source.key}`);
    } catch (error) {
      // A closed requisition answers 404/410 while the sitemap may still list it. A page whose markup no
      // longer matches is a failed posting/run, never a gone posting (rule 2).
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 404 || status === 410)
        throw new PostingGone(`SuccessFactors job ${posting.id} is gone (${status})`);
      throw error;
    }
  },

  map({ id: postingId, listing, detail }) {
    const page = lookup(detail);
    const rawProperties = obj(page("properties"));
    const properties = lookup(rawProperties);
    const copiedProperties: JsonObject = {};
    for (const key of Object.keys(rawProperties)) {
      const value = rawProperties[key];
      if (value !== undefined && value !== null) copiedProperties[key] = value;
    }
    const postedAt = isoDate(page("datePosted"));
    const validThrough = isoDate(page("validThrough"));
    const extras: JsonObject = {};
    const put = (key: string, value: Json | undefined) => {
      if (value !== undefined) extras[key] = value;
    };
    put("organization", stated(page("organization")));
    put("industry", stated(page("industry")));
    if (Object.keys(copiedProperties).length) put("properties", copiedProperties);
    if (postedAt === undefined) put("datePosted", stated(page("datePosted")));
    if (validThrough === undefined) put("validThrough", stated(page("validThrough")));
    const locationDetails: Json[] = [];
    const propertyLocation = stated(properties("location"));
    const places = arr(page("addresses")).map((value) => {
      const address = obj(value);
      const [city, region, country, postalCode, street] = [
        stated(address.city),
        stated(address.region),
        stated(address.country),
        stated(address.postalCode),
        stated(address.street),
      ];
      const text = [city, region, country].filter(Boolean).join(", ") || street || "";
      if (postalCode) {
        locationDetails.push({
          ...(text ? { location: text } : {}),
          postalCode,
        });
      }
      return { text, hints: { city, region, country } };
    });
    if (places.every((place) => !place.text) && propertyLocation)
      places.push({
        text: propertyLocation,
        hints: { city: undefined, region: undefined, country: undefined },
      });
    if (locationDetails.length) put("locationDetails", locationDetails);
    return {
      postingId,
      title: str(page("title")) ?? "",
      url: str(lookup(listing)("url")),
      applyUrl: str(page("applyUrl")),
      description: describe(page("descriptionHtml")),
      locations: locations(places),
      department: stated(properties("department")),
      postedAt,
      expiresAt: validThrough,
      compensation: [],
      experience: [],
      extras,
    };
  },
};

/** Source fields intentionally ignored: the listing id duplicates postingId. */
export const IGNORED_FIELDS = ["listing.id"];
