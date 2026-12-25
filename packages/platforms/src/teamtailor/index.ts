import type { Json, JsonObject, Platform, SourceConfig, WorkMode } from "@tallo/contracts";
import { arr, isObject, obj, str } from "@tallo/contracts";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { describe, locations, lookup, requireKey, SchemaError, XML_ENTITIES } from "../kit.ts";

/**
 * Teamtailor career sites publish their open jobs as one RSS feed, description included:
 * `https://<key>.teamtailor.com/jobs.rss`. One answer holds at most 100 items (checked live: a board with 112
 * jobs answers 100, and `?offset=100` the other 12), so a full answer is followed by the next `offset`.
 * An unknown subdomain answers 404; a real board with no jobs answers 200 with an empty channel.
 */
const HOST_SUFFIX = "teamtailor.com";
export const requestHosts = (source: SourceConfig): string[] => [`${source.key}.${HOST_SUFFIX}`];
const url = (source: SourceConfig, offset: number) =>
  `https://${source.key}.${HOST_SUFFIX}/jobs.rss${offset ? `?offset=${offset}` : ""}`;

/** Items in a full answer. A shorter answer is the end of the feed. */
const PAGE = 100;

// Text stays text: zip codes keep leading zeros, nothing becomes a number or boolean.
const parser = new XMLParser({
  processEntities: XML_ENTITIES,
  parseTagValue: false,
  parseAttributeValue: false,
  ignoreAttributes: true,
  isArray: (name) => name === "item" || name === "tt:location",
});

/** Parse a feed into its item objects. Anything that is not an RSS channel is a schema error. */
function parseFeed(xml: string): JsonObject[] {
  if (XMLValidator.validate(xml) !== true) throw new SchemaError("Invalid Teamtailor XML");
  let doc: unknown;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    throw new SchemaError(`Teamtailor feed is not XML: ${(e as Error).message}`);
  }
  const channel = obj(obj(doc).rss).channel;
  if (!isObject(channel)) throw new SchemaError("Expected rss.channel in Teamtailor feed");
  const items = channel.item;
  if (items === undefined) return [];
  if (!Array.isArray(items) || !items.every(isObject))
    throw new SchemaError("Expected channel items to be objects");
  return items;
}

export const WORK_MODES: Record<string, WorkMode> = {
  fully: "remote",
  hybrid: "hybrid",
  onsite: "onsite",
};

export const teamtailor: Platform = {
  id: "teamtailor",
  version: 3,
  hosts: ["*.teamtailor.com"],
  validate: (source) => requireKey(source, /^[a-z0-9][a-z0-9-]*(?:\.na)?$/i),

  async *list(source, ctx) {
    const seen = new Set<string>();
    let offset = 0;
    for (;;) {
      const { data } = await ctx.http.getText(url(source, offset));
      const items = parseFeed(data);
      let fresh = 0;
      for (const item of items) {
        const guid = str(item.guid);
        if (!guid) throw new SchemaError("Teamtailor item without a guid");
        if (seen.has(guid)) continue;
        seen.add(guid);
        fresh++;
        yield { id: guid, listing: item };
      }
      if (items.length < PAGE) break;
      // A full answer that adds nothing new means offset paging is not working: say so, never close on it.
      if (fresh === 0) {
        ctx.record({
          code: "pagination",
          message: `offset ${offset} repeated earlier items`,
          url: url(source, offset),
        });
        return { complete: false, emptyIsAuthoritative: false };
      }
      if (seen.size >= ctx.maxPostings) return { complete: false, emptyIsAuthoritative: false };
      offset += items.length;
    }
    return { complete: true, emptyIsAuthoritative: true };
  },

  map({ id: postingId, listing }) {
    const read = lookup(listing);
    const locationDetails: JsonObject[] = [];
    const places = arr(obj(read("tt:locations"))["tt:location"]).map((l) => {
      const loc = lookup(l);
      const city = str(loc("tt:city"));
      const country = str(loc("tt:country"));
      const name = str(loc("tt:name"));
      const address = str(loc("tt:address"));
      const zip = str(loc("tt:zip"));
      const text = [city, country].filter(Boolean).join(", ") || name;
      if (address || zip) {
        locationDetails.push({
          ...(text ? { location: text } : {}),
          ...(address ? { streetAddress: address } : {}),
          ...(zip ? { postalCode: zip } : {}),
        });
      }
      return { text, hints: { city, country } };
    });
    const role = str(read("tt:role"));
    const division = str(read("tt:division"));
    const extras: Record<string, Json> = {};
    if (role) extras.role = role;
    if (division) extras.division = division;
    const companyName = str(read("company_name"));
    if (companyName) extras.companyName = companyName;
    const companyUuid = str(read("company_uuid"));
    if (companyUuid) extras.companyUuid = companyUuid;
    if (locationDetails.length) extras.locationDetails = locationDetails;
    return {
      postingId,
      title: str(read("title")) ?? "",
      url: str(read("link")),
      description: describe(read("description")),
      locations: locations(places),
      workMode: WORK_MODES[str(read("remoteStatus")) ?? ""],
      department: str(read("tt:department")),
      postedAt: rfc822(str(read("pubDate"))),
      compensation: [],
      experience: [],
      extras,
    };
  },
};

/** Source fields intentionally ignored: the feed guid is the postingId; location name is mapped when city/country are absent. */
export const IGNORED_FIELDS = ["listing.guid"];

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

const RFC822 =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/;

/**
 * RFC 822 date (`Mon, 16 Nov 2026 10:25:07 +0100`) in that exact format to ISO; undefined when it is not
 * that calendar date/time or the offset is invalid.
 */
function rfc822(value: string | undefined): string | undefined {
  const match = RFC822.exec(value ?? "");
  if (!match) return undefined;
  const month = MONTHS[match[2] ?? ""];
  if (month === undefined) return undefined;
  const [day, year, hour, minute, second, sign, offHour, offMinute] = [
    Number(match[1]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    match[7],
    Number(match[8]),
    Number(match[9]),
  ];
  if (hour > 23 || minute > 59 || second > 59 || offHour > 23 || offMinute > 59) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return undefined;
  const offsetMs = (sign === "-" ? -1 : 1) * (offHour * 60 + offMinute) * 60_000;
  const ms = date.valueOf() + ((hour * 60 + minute) * 60 + second) * 1000 - offsetMs;
  return new Date(ms).toISOString();
}
