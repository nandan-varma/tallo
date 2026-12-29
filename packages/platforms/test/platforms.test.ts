import type { CollectContext, HttpInit, HttpResponse, Json, RawPosting } from "@tallo/contracts";
import { arr, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import {
  ashby,
  greenhouse,
  lever,
  oraclecloud,
  PostingGone,
  platformFor,
  recruitee,
  requestHosts,
  SchemaError,
  smartrecruiters,
  workable,
  workday,
} from "../src/index.ts";
import { drain, fakeCtx, fixture, source } from "./helpers.ts";

const jobs = (name: string, key: string): Json[] => obj(fixture(name))[key] as Json[];

/** A ctx whose Http answers 304 to a matching If-None-Match and 200 with an ETag otherwise. */
function etagCtx(etag: string, body: Json, validator?: string) {
  const sent: (Record<string, string> | undefined)[] = [];
  const respond = async (url: string, init?: HttpInit): Promise<HttpResponse> => {
    sent.push(init?.headers);
    return init?.headers?.["if-none-match"] === etag
      ? { status: 304, url, data: null, etag }
      : { status: 200, url, data: body, etag };
  };
  const ctx: CollectContext = {
    http: {
      getJson: respond,
      postJson: async () => fail("no POST"),
      getText: async () => fail("no text"),
    },
    maxPostings: 1000,
    record() {},
    ...(validator ? { validator } : {}),
  };
  return { ctx, sent };
}
const fail = (msg: string): never => {
  throw new Error(msg);
};

describe.each([
  ["greenhouse", greenhouse, "greenhouse-list"],
  ["ashby", ashby, "ashby-list"],
] as const)("%s conditional listing", (name, platform, fixtureName) => {
  const src = source(name, "acme");
  it("sends no validator on a first run and returns the response ETag", async () => {
    const { ctx, sent } = etagCtx('W/"v1"', fixture(fixtureName));
    const { items, result } = await drain(platform.list(src, ctx));
    expect(sent[0]?.["if-none-match"]).toBeUndefined();
    expect(items.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ complete: true, validator: 'W/"v1"' });
    expect(result.notModified).toBeUndefined();
  });
  it("sends the stored validator and reports a 304 as notModified without yielding", async () => {
    const { ctx, sent } = etagCtx('W/"v1"', fixture(fixtureName), 'W/"v1"');
    const { items, result } = await drain(platform.list(src, ctx));
    expect(sent[0]?.["if-none-match"]).toBe('W/"v1"');
    expect(items).toEqual([]);
    expect(result).toEqual({
      complete: true,
      emptyIsAuthoritative: false,
      notModified: true,
      validator: 'W/"v1"',
    });
  });
  it("lists in full when the board changed since the stored validator", async () => {
    const { ctx } = etagCtx('W/"v2"', fixture(fixtureName), 'W/"v1"');
    const { items, result } = await drain(platform.list(src, ctx));
    expect(items.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ validator: 'W/"v2"' });
  });
});

describe("platforms without a verified conditional listing", () => {
  it.each([
    ["lever", lever, "lever-list"],
    ["smartrecruiters", smartrecruiters, null],
  ] as const)("%s never sends a validator", async (name, platform, fixtureName) => {
    const sent: unknown[] = [];
    const ctx: CollectContext = {
      http: {
        getJson: async (url, init) => {
          sent.push(init?.headers);
          return {
            status: 200,
            url,
            data: fixtureName ? fixture(fixtureName) : { content: [], totalFound: 0 },
          };
        },
        postJson: async () => fail("no POST"),
        getText: async () => fail("no text"),
      },
      maxPostings: 1000,
      record() {},
      validator: 'W/"v1"',
    };
    const { result } = await drain(platform.list(source(name, "acme"), ctx));
    expect(sent.every((h) => h === undefined)).toBe(true);
    expect(result.validator).toBeUndefined();
  });
});

describe("registry", () => {
  it("rejects unknown platforms and bad keys", () => {
    expect(() => platformFor(source("nope", "x"))).toThrow(/Unknown platform/);
    expect(() => platformFor(source("greenhouse", "../etc"))).toThrow(/Invalid/);
    expect(() => platformFor(source("workday", "target", {}))).toThrow(/tenant\/site/);
  });
});

describe("greenhouse", () => {
  const src = source("greenhouse", "stripe");
  it("lists every row with its listing untouched", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("greenhouse-list"));
    const { items, result } = await drain(greenhouse.list(src, ctx));
    expect(urls).toEqual([
      "https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true&pay_transparency=true",
    ]);
    expect(items.map((i) => i.listing)).toEqual(jobs("greenhouse-list", "jobs"));
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });
  it("maps pay transparency, locations and description from detail", () => {
    const detail = fixture("greenhouse-detail");
    const raw: RawPosting = { id: "5456619008", listing: detail, detail };
    const job = greenhouse.map(raw, source("greenhouse", "anthropic"));
    expect(job).toMatchObject({
      postingId: "5456619008",
      title: "3P Revenue Accounting & Reporting",
      department: "Finance",
    });
    expect(job.compensation[0]).toMatchObject({
      min: 190000,
      max: 230000,
      currency: "USD",
      interval: "year",
      component: "base",
    });
    expect(job.locations.map((l) => l.text)).toEqual(
      expect.arrayContaining(["San Francisco, CA", "Seattle, WA"]),
    );
    // Greenhouse states only the place's name; the country is not read from "San Francisco, CA".
    expect(job.locations[0]).toMatchObject({ primary: true, text: "San Francisco, CA" });
    expect(job.locations[0]?.countryCode).toBeUndefined();
    expect(job.description.length).toBeGreaterThan(500);
    expect(job.description).not.toContain("<");
  });
  it("keeps a Greenhouse pay range's interval unknown unless its exact title label is in the table", () => {
    const listing = {
      id: 1,
      title: "Engineer",
      pay_input_ranges: [
        { min_cents: 9000000, max_cents: 12000000, currency_type: "USD", title: "Salary" },
        { min_cents: 200000, max_cents: 300000, currency_type: "USD", title: "Hourly Salary:" },
      ],
    };
    const job = greenhouse.map(
      { id: "1", listing, detail: undefined },
      source("greenhouse", "acme"),
    );
    expect(job.compensation).toEqual([
      {
        min: 90000,
        max: 120000,
        currency: "USD",
        interval: "unknown",
        component: "base",
        text: "Salary",
      },
      {
        min: 2000,
        max: 3000,
        currency: "USD",
        interval: "hour",
        component: "base",
        text: "Hourly Salary:",
      },
    ]);
  });
  it("treats a malformed response as a failed run, not an empty board", async () => {
    const { ctx } = fakeCtx(() => ({ unexpected: true }));
    await expect(drain(greenhouse.list(src, ctx))).rejects.toThrow(/Expected array/);
  });

  it("reads the work mode from the Location Type label", () => {
    const detail = fixture("greenhouse-detail");
    const job = greenhouse.map({ id: "5456619008", listing: detail, detail }, src);
    // The detail's metadata states "Location Type: On-Site" and no Workplace Type.
    expect(job.workMode).toBe("onsite");
    expect(job.requisitionId).toBe("REQ-26-1145-01");
    const hybrid = greenhouse.map(
      {
        id: "9",
        listing: {
          id: 9,
          title: "Analyst",
          metadata: [{ id: 1, name: "Location Type", value: "Hybrid (Travel-Required)" }],
        },
        detail: undefined,
      },
      src,
    );
    expect(hybrid.workMode).toBe("hybrid");
  });

  it("drops the 'See Opening ID' placeholder requisition id instead of storing it", () => {
    const row = jobs("greenhouse-list", "jobs")[0]!;
    expect(obj(row).requisition_id).toBe("See Opening ID");
    const job = greenhouse.map({ id: "1", listing: row, detail: undefined }, src);
    expect(job.requisitionId).toBeUndefined();
  });

  it("keeps the board-stated employer name in extras", () => {
    const detail = fixture("greenhouse-detail");
    const job = greenhouse.map({ id: "5456619008", listing: detail, detail }, src);
    expect(job.extras.companyName).toBe("Anthropic");
  });
});

describe("lever", () => {
  const src = source("lever", "palantir");
  it("lists postings and maps the full description, categories and country", async () => {
    const { ctx } = fakeCtx(() => fixture("lever-list"));
    const { items, result } = await drain(lever.list(src, ctx));
    expect(items).toHaveLength(2);
    expect(result.emptyIsAuthoritative).toBe(true);
    const job = lever.map(items[0]!, src);
    expect(job.title).toBeTruthy();
    expect(job.locations[0]?.countryCode).toBe("SG");
    expect(job.workMode).toBe("hybrid");
    expect(job.department ?? job.team).toBeTruthy();
    expect(job.description.length).toBeGreaterThan(300);
    expect(job.postedAt).toMatch(/^\d{4}-/);
  });
  it("maps structured salary ranges with their interval", () => {
    const listing = {
      ...obj((fixture("lever-list") as Json[])[0]),
      salaryRange: { currency: "USD", interval: "per-hour-wage", min: 40, max: 55 },
    };
    const job = lever.map({ id: "x", listing }, src);
    expect(job.compensation).toEqual([
      { min: 40, max: 55, currency: "USD", interval: "hour", component: "base" },
    ]);
  });
  it("leaves the pay interval unknown when the source does not state it, whatever the amount", () => {
    const listing = {
      ...obj((fixture("lever-list") as Json[])[0]),
      salaryRange: { currency: "USD", min: 90000, max: 120000 },
    };
    const job = lever.map({ id: "x", listing }, src);
    expect(job.compensation).toEqual([
      { min: 90000, max: 120000, currency: "USD", interval: "unknown", component: "base" },
    ]);
  });

  it("hints the posting's country on the primary location only", () => {
    const base = obj((fixture("lever-list") as Json[])[0]);
    const listing = {
      ...base,
      country: "SG",
      categories: {
        ...obj(base.categories),
        allLocations: ["Singapore, Singapore", "Tokyo, Japan"],
      },
    };
    const job = lever.map({ id: "x", listing }, src);
    expect(job.locations).toHaveLength(2);
    expect(job.locations[0]).toMatchObject({ primary: true, countryCode: "SG" });
    // The posting's country does not describe the second place; it stays unknown.
    expect(job.locations[1]?.countryCode).toBeUndefined();
    expect(job.locations[1]?.primary).toBeUndefined();
  });
});

describe("workable", () => {
  const src = source("workable", "huggingface");
  it("lists the whole board from one request and maps structured fields", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("workable-list"));
    const { items, result } = await drain(workable.list(src, ctx));
    expect(urls).toHaveLength(1);
    expect(items).toHaveLength(2);
    expect(items[0]?.id).toBe("81B46579FE");
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    const job = workable.map(items[0]!, src);
    expect(job.title).toContain("Machine Learning");
    expect(job.applyUrl).toBe("https://apply.workable.com/j/81B46579FE/apply");
    expect(job.workMode).toBe("remote");
    expect(job.locations[0]).toMatchObject({ city: "Paris", countryCode: "FR", primary: true });
    expect(job.department).toBe("Open Source");
    expect(job.employmentType).toBe("Full-time");
    expect(job.postedAt).toBe("2026-05-29");
    expect(job.description.length).toBeGreaterThan(200);
    expect(job.compensation).toEqual([]);
    expect(job.extras).toEqual({ function: "Engineering", industry: "Computer Software" });
  });
  it("leaves blank source strings unset and maps country-only locations", async () => {
    const { ctx } = fakeCtx(() => fixture("workable-list"));
    const { items } = await drain(workable.list(src, ctx));
    const job = workable.map(items[1]!, src);
    expect(job.employmentType).toBeUndefined();
    expect(job.requisitionId).toBe("304379");
    expect(job.extras.createdAt).toBe("2026-10-20");
    expect(job.locations[0]).toMatchObject({ text: "Netherlands", countryCode: "NL" });
    expect(job.locations[0]?.city).toBeUndefined();
  });
  it("falls back to the job-level place when every per-place entry is blank", async () => {
    const { ctx } = fakeCtx(() => fixture("workable-list"));
    const { items } = await drain(workable.list(src, ctx));
    const job = items[0]!;
    const [first, second] = jobs("workable-list", "jobs");
    const noPlaces = workable.map({ id: job.id, listing: { ...obj(first), locations: [] } }, src);
    expect(noPlaces.locations).toEqual([
      {
        text: "Paris, Île-de-France, France",
        city: "Paris",
        region: "Île-de-France",
        country: "France",
        countryCode: "FR",
        remote: true,
        primary: true,
      },
    ]);
    const blankPlace = workable.map(
      {
        id: job.id,
        listing: { ...obj(second), locations: [{ city: "", region: "", country: "" }] },
      },
      src,
    );
    expect(blankPlace.locations[0]).toMatchObject({
      text: "Netherlands",
      countryCode: "NL",
      primary: true,
    });
    expect(blankPlace.locations[0]?.city).toBeUndefined();
  });
  it("fails on a malformed response and keeps an empty board non-authoritative", async () => {
    await expect(drain(workable.list(src, fakeCtx(() => ({ jobs: "x" })).ctx))).rejects.toThrow(
      SchemaError,
    );
    await expect(drain(workable.list(src, fakeCtx(() => []).ctx))).rejects.toThrow(SchemaError);
    const { result } = await drain(workable.list(src, fakeCtx(() => ({ jobs: [] })).ctx));
    expect(result.emptyIsAuthoritative).toBe(false);
  });
});

describe("ashby", () => {
  const src = source("ashby", "ramp");
  it("maps components, secondary locations and workplace type", async () => {
    const { ctx } = fakeCtx(() => fixture("ashby-list"));
    const { items } = await drain(ashby.list(src, ctx));
    const job = ashby.map(items[0]!, src);
    expect(job.compensation.find((c) => c.component === "base")).toMatchObject({
      currency: "USD",
      interval: "year",
    });
    expect(job.locations.length).toBeGreaterThan(0);
    expect(job.locations[0]?.countryCode).toBe("US");
    expect(job.description.length).toBeGreaterThan(300);
    expect(job.title).toBe(job.title.trim());
  });
  it("skips unlisted postings", async () => {
    const row = obj((jobs("ashby-list", "jobs") as Json[])[0]);
    const { ctx } = fakeCtx(() => ({ jobs: [row, { ...row, id: "hidden", isListed: false }] }));
    expect((await drain(ashby.list(src, ctx))).items).toHaveLength(1);
  });
  it("keeps Commission as an unknown component rather than calling it bonus", () => {
    const row = obj((jobs("ashby-list", "jobs") as Json[])[0]);
    const listing = {
      ...row,
      compensation: {
        compensationTiers: [
          {
            title: null,
            components: [
              {
                compensationType: "Commission",
                minValue: 1000,
                maxValue: 2000,
                currencyCode: "USD",
                interval: "1 YEAR",
                summary: "Commission",
              },
            ],
          },
        ],
      },
    };
    expect(ashby.map({ id: "x", listing }, src).compensation[0]).toMatchObject({
      component: "unknown",
      interval: "year",
    });
  });
  it("keeps per-tier compensation notes in extras", () => {
    const row = obj((jobs("ashby-list", "jobs") as Json[])[0]);
    const compensation = obj(row.compensation);
    const tiers = arr(compensation.compensationTiers);
    const listing = {
      ...row,
      compensation: {
        ...compensation,
        compensationTiers: [
          { ...obj(tiers[0]), additionalInformation: "Total OTE with 70/30 split" },
        ],
      },
    };
    const job = ashby.map({ id: "x", listing }, src);
    expect(job.extras.compensationNotes).toEqual(["Total OTE with 70/30 split"]);
  });
});

describe("smartrecruiters", () => {
  const src = source("smartrecruiters", "servicenow");
  it("pages until totalFound and merges the detail job ad", async () => {
    const rowsFx = jobs("smartrecruiters-list", "content") as Json[];
    const { ctx, urls } = fakeCtx((url) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return { offset, limit: 100, totalFound: 150, content: offset === 0 ? rowsFx : [rowsFx[0]!] };
    });
    const { items, result } = await drain(smartrecruiters.list(src, ctx));
    expect(urls).toHaveLength(2);
    expect(items).toHaveLength(3);
    // 3 of 150 rows arrived: the listing is partial and must not close anything.
    expect(result.complete).toBe(false);
    const detail = fixture("smartrecruiters-detail");
    const job = smartrecruiters.map({ id: "1", listing: rowsFx[0]!, detail }, src);
    expect(job).toMatchObject({
      title: "Associate Software Engineer",
      requisitionId: "JB0076564",
      department: "Engineering, Infrastructure and Operations",
    });
    expect(job.locations[0]).toMatchObject({ countryCode: "US", city: "Santa Clara" });
    expect(job.description).toContain("Company Description");
    expect(job.extras).toHaveProperty("customFields");
    expect(job.extras).toMatchObject({
      companyName: "ServiceNow",
      locationAddress: "Building A,B,C 2225 Lawson Lane",
      locationPostalCode: "95054",
    });
  });
  it("maps structured compensation and keeps a stated zero amount", () => {
    const detail = obj(fixture("smartrecruiters-detail"));
    const job = smartrecruiters.map(
      {
        id: "1",
        listing: jobs("smartrecruiters-list", "content")[0]!,
        detail: {
          ...detail,
          compensation: { min: 6000, max: 7000, currency: "SGD", period: "MONTHLY" },
        },
      },
      src,
    );
    expect(job.compensation).toEqual([
      { min: 6000, max: 7000, currency: "SGD", interval: "month", component: "base" },
    ]);
    const maxOnly = smartrecruiters.map(
      {
        id: "1",
        listing: jobs("smartrecruiters-list", "content")[0]!,
        detail: {
          ...detail,
          compensation: { max: 10600, currency: "MYR", period: "MONTHLY" },
        },
      },
      src,
    );
    expect(maxOnly.compensation).toEqual([
      { max: 10600, currency: "MYR", interval: "month", component: "base" },
    ]);
    const zero = smartrecruiters.map(
      {
        id: "1",
        listing: jobs("smartrecruiters-list", "content")[0]!,
        detail: {
          ...detail,
          compensation: { min: 0, max: 0, currency: "SGD", period: "YEARLY" },
        },
      },
      src,
    );
    expect(zero.compensation).toEqual([
      { min: 0, max: 0, currency: "SGD", interval: "year", component: "base" },
    ]);
    const zeroMin = smartrecruiters.map(
      {
        id: "1",
        listing: jobs("smartrecruiters-list", "content")[0]!,
        detail: {
          ...detail,
          compensation: { min: 0, max: 100, currency: "USD", period: "YEARLY" },
        },
      },
      src,
    );
    expect(zeroMin.compensation).toEqual([
      { min: 0, max: 100, currency: "USD", interval: "year", component: "base" },
    ]);
  });
  it("leaves workMode unknown when both remote and hybrid are flagged", () => {
    const detail = obj(fixture("smartrecruiters-detail"));
    const detailLocation = obj(detail.location);
    const listing = jobs("smartrecruiters-list", "content")[0]!;
    const workMode = (flags: { remote: boolean; hybrid: boolean }) =>
      smartrecruiters.map(
        {
          id: "1",
          listing,
          detail: { ...detail, location: { ...detailLocation, ...flags } },
        },
        src,
      ).workMode;
    expect(workMode({ remote: true, hybrid: false })).toBe("remote");
    expect(workMode({ remote: false, hybrid: true })).toBe("hybrid");
    expect(workMode({ remote: true, hybrid: true })).toBeUndefined();
    expect(workMode({ remote: false, hybrid: false })).toBeUndefined();
  });
  it("is complete when every row up to totalFound arrived", async () => {
    const rowsFx = jobs("smartrecruiters-list", "content") as Json[];
    const { ctx } = fakeCtx(() => ({ totalFound: rowsFx.length, content: rowsFx }));
    expect((await drain(smartrecruiters.list(src, ctx))).result.complete).toBe(true);
  });
  it("treats a posting the API no longer has (404) as gone, and other failures as failures", async () => {
    const failing = (status: number): CollectContext => ({
      http: {
        getJson: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
        postJson: async () => fail("no POST"),
        getText: async () => fail("no text"),
      },
      maxPostings: 1000,
      record() {},
    });
    const posting = { id: "744000099999999", listing: {} };
    await expect(smartrecruiters.detail?.(src, posting, failing(404))).rejects.toBeInstanceOf(
      PostingGone,
    );
    await expect(smartrecruiters.detail?.(src, posting, failing(500))).rejects.toThrow("HTTP 500");
  });
  it("maps the scheduled unpublish date as the expiry", () => {
    const listing = { id: "1", name: "Nurse", unpublishOn: "2026-12-01T05:00:00.000Z" };
    expect(smartrecruiters.map({ id: "1", listing }, src).expiresAt).toBe(
      "2026-12-01T05:00:00.000Z",
    );
  });
});

describe("workday", () => {
  const src = source("workday", "target/targetcareers", { wd: "wd5" });
  const list = fixture("workday-list") as { jobPostings: Json[] };
  const row = (n: number): Json => ({ ...obj(list.jobPostings[0]), externalPath: `/job/x/${n}` });

  it("pages a small board to the end", async () => {
    const all = Array.from({ length: 45 }, (_, i) => row(i));
    const { ctx } = fakeCtx((_u, body) => {
      const { offset } = obj(body) as { offset: number };
      return { total: 45, jobPostings: all.slice(offset, offset + 20), facets: [] };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(45);
    expect(result.complete).toBe(true);
  });

  it("accepts a well-formed empty listing without making it authoritative", async () => {
    const { ctx } = fakeCtx(() => ({ total: 0, jobPostings: [], facets: [] }));
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toEqual([]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("keeps collecting when later pages report a larger total", async () => {
    const all = Array.from({ length: 41 }, (_, i) => row(i));
    const { ctx } = fakeCtx((_u, body) => {
      const offset = obj(body).offset as number;
      return {
        total: offset === 0 ? 40 : 41,
        jobPostings: all.slice(offset, offset + 20),
        facets: [],
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(41);
    expect(result.complete).toBe(true);
  });

  it("skips a posting without externalPath as a non-blocking issue, keeping the listing complete", async () => {
    const { externalPath: _gone, ...unidentified } = obj(row(0));
    const { ctx, issues } = fakeCtx(() => ({
      total: 3,
      jobPostings: [row(1), unidentified, row(2)],
      facets: [],
    }));
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items.map((i) => i.id)).toEqual(["/job/x/1", "/job/x/2"]);
    // The unidentified row is one of the three the board reported, so nothing is missing.
    expect(result.complete).toBe(true);
    expect(issues).toEqual([
      { code: "schema", message: "Workday postings without externalPath skipped: 1" },
    ]);
  });

  it("keeps a real AccentureCareers listing complete when one row has no externalPath", async () => {
    const accenture = source("workday", "accenture/AccentureCareers", { wd: "wd103" });
    const page = fixture("workday-accenture-list") as { total: number; jobPostings: Json[] };
    const { ctx, issues } = fakeCtx(() => page);
    const { items, result } = await drain(workday.list(accenture, ctx));
    expect(items.map((i) => i.id)).toHaveLength(2);
    expect(result.complete).toBe(true);
    expect(issues.map((i) => i.message)).toEqual([
      "Workday postings without externalPath skipped: 1",
    ]);
  });

  it("counts a row without externalPath once, however many pages repeat it", async () => {
    const unidentified = { bulletFields: ["R00338212", "London"] };
    const { ctx, issues } = fakeCtx((_u, body) => {
      const offset = obj(body).offset as number;
      // Two real pages of 20 rows, so 39 distinct rows in all, one of them unidentifiable.
      const page = Array.from({ length: 19 }, (_, i) => row(offset + i));
      return { total: 39, jobPostings: [...page, unidentified], facets: [] };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(38);
    expect(result.complete).toBe(true);
    expect(issues.filter((i) => i.message.includes("externalPath"))).toHaveLength(1);
  });

  it("reports all distinct unidentified rows once per listing with their count", async () => {
    const unidentified = Array.from({ length: 60 }, (_, i) => ({ bulletFields: [`U${i}`] }));
    const all = [...Array.from({ length: 3 }, (_, i) => row(i)), ...unidentified];
    const { ctx, issues } = fakeCtx((_u, body) => {
      const offset = obj(body).offset as number;
      return { total: 63, jobPostings: all.slice(offset, offset + 20), facets: [] };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(3);
    expect(result.complete).toBe(true);
    expect(issues).toEqual([
      { code: "schema", message: "Workday postings without externalPath skipped: 60" },
    ]);
  });

  it("still reports a real shortfall when duplicate pages hide missing postings", async () => {
    const unidentified = { bulletFields: ["R1"] };
    const { ctx, issues } = fakeCtx(() => ({
      total: 40,
      jobPostings: [...Array.from({ length: 19 }, (_, i) => row(i)), unidentified],
      facets: [],
    }));
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(19);
    expect(result.complete).toBe(false);
    expect(issues).toContainEqual({
      code: "pagination",
      message: "Workday listing has 20 jobs, fewer than reported 40",
    });
  });

  it.each([
    [422, /HTTP 422 on the first request: the tenant is not served/],
    [403, /HTTP 403 \(permission denied\) on the first request/],
  ])(
    "turns a first-request %i into a readable failed run that never claims a 404",
    async (status, message) => {
      const ctx: CollectContext = {
        http: {
          getJson: async () => {
            throw Object.assign(new Error(`HTTP ${status}`), { status });
          },
          postJson: async () => {
            throw Object.assign(new Error(`HTTP ${status}`), { status });
          },
          getText: async () => {
            throw Object.assign(new Error(`HTTP ${status}`), { status });
          },
        },
        maxPostings: 1_000_000,
        record: () => {},
      };
      await expect(drain(workday.list(src, ctx))).rejects.toThrow(message);
    },
  );

  it("leaves a later-page rejection to the engine unchanged", async () => {
    const { ctx } = fakeCtx((_u, body) => {
      if (obj(body).offset === 0)
        return { total: 40, jobPostings: Array.from({ length: 20 }, (_, i) => row(i)), facets: [] };
      throw Object.assign(new Error("HTTP 422"), { status: 422 });
    });
    const failing: CollectContext = {
      ...ctx,
      http: {
        ...ctx.http,
        postJson: async (url, body) => {
          if (obj(body).offset === 0) return ctx.http.postJson(url, body);
          throw Object.assign(new Error("HTTP 422"), { status: 422 });
        },
      },
    };
    await expect(drain(workday.list(src, failing))).rejects.toThrow("HTTP 422");
  });

  it.each([undefined, null, -1, 1.5, "20", Number.POSITIVE_INFINITY])(
    "rejects an invalid reported total %s instead of inferring a complete listing",
    async (total) => {
      const { ctx } = fakeCtx(() => ({
        ...(total === undefined ? {} : { total }),
        jobPostings: [row(1)],
        facets: [],
      }));
      await expect(drain(workday.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
    },
  );

  it("validates the reported total on later pages too", async () => {
    const { ctx } = fakeCtx((_u, body) => ({
      ...(obj(body).offset === 0 ? { total: 40 } : {}),
      jobPostings: Array.from({ length: 20 }, (_, i) => row((obj(body).offset as number) + i)),
      facets: [],
    }));
    await expect(drain(workday.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
  });

  it("reports duplicate pages that leave fewer unique jobs than advertised as incomplete", async () => {
    const { ctx, issues } = fakeCtx(() => ({
      total: 40,
      jobPostings: Array.from({ length: 20 }, (_, i) => row(i)),
      facets: [],
    }));
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(20);
    expect(result.complete).toBe(false);
    expect(issues).toContainEqual({
      code: "pagination",
      message: "Workday listing has 20 jobs, fewer than reported 40",
    });
  });

  it("keeps a count shortfall under 1% incomplete when every page is full", async () => {
    const all = Array.from({ length: 101 }, (_, i) => row(i));
    const { ctx, issues } = fakeCtx((_u, body) => {
      const offset = obj(body).offset as number;
      const page = all.slice(offset, offset + 20);
      // Reports 102 jobs, but the last page repeats its only row so no page comes back short.
      return {
        total: 102,
        jobPostings: offset === 100 ? [...page, row(100)] : page,
        facets: [],
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(101);
    expect(result.complete).toBe(false);
    expect(issues).toEqual([
      {
        code: "pagination",
        message: "Workday listing has 101 jobs, fewer than reported 102",
      },
    ]);
  });

  it("reports capped boards whose facets do not cover the reported total as incomplete", async () => {
    const { ctx, issues } = fakeCtx((_u, body) => {
      const { offset, appliedFacets } = obj(body) as {
        offset: number;
        appliedFacets: Record<string, string[]>;
      };
      const filtered = !!appliedFacets.state;
      return {
        total: filtered ? 20 : 2500,
        jobPostings: Array.from({ length: 20 }, (_, i) => row(offset + i)),
        facets: filtered
          ? []
          : [
              {
                facetParameter: "state",
                values: [
                  { id: "a", count: 20 },
                  { id: "b", count: 20 },
                ],
              },
            ],
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(2000);
    expect(result.complete).toBe(false);
    expect(issues).toContainEqual({
      code: "pagination",
      message: "Workday listing has 2000 jobs, fewer than reported 2500",
    });
  });

  it.each([
    [0, 0],
    [0, 7],
    [20, 7],
  ])(
    "reports a premature page at offset %i with %i rows as incomplete",
    async (shortOffset, count) => {
      const { ctx, issues } = fakeCtx((_u, body) => {
        const offset = obj(body).offset as number;
        return {
          total: 50,
          jobPostings: Array.from({ length: offset === shortOffset ? count : 20 }, (_, i) =>
            row(offset + i),
          ),
          facets: [],
        };
      });
      const { items, result } = await drain(workday.list(src, ctx));
      expect(items).toHaveLength(shortOffset + count);
      expect(result.complete).toBe(false);
      expect(issues).toEqual([
        {
          code: "pagination",
          message: `Workday short page at offset ${shortOffset}: received ${count} of 50 jobs`,
        },
      ]);
    },
  );

  it("propagates a premature facet page to the whole listing without losing other slices", async () => {
    const facets = [
      {
        facetParameter: "state",
        values: [
          { id: "a", count: 30 },
          { id: "b", count: 20 },
        ],
      },
    ];
    const { ctx, issues } = fakeCtx((_u, body) => {
      const { offset, appliedFacets } = obj(body) as {
        offset: number;
        appliedFacets: Record<string, string[]>;
      };
      const state = appliedFacets.state?.[0];
      if (!state)
        return {
          total: 2000,
          jobPostings: Array.from({ length: 20 }, (_, i) => row(1000 + offset + i)),
          facets,
        };
      const count = state === "a" && offset === 20 ? 5 : 20;
      return {
        total: state === "a" ? 30 : 20,
        jobPostings: Array.from({ length: count }, (_, i) =>
          row((state === "a" ? 0 : 100) + offset + i),
        ),
        facets: [],
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues).toEqual([
      { code: "pagination", message: "Workday short page at offset 20: received 5 of 30 jobs" },
    ]);
    expect(items.some((posting) => posting.id === "/job/x/24")).toBe(true);
    expect(items.some((posting) => posting.id === "/job/x/119")).toBe(true);
  });

  it("splits capped boards by facet and dedupes overlap", async () => {
    // Two 1,251-job facets cover the 2,501-job board with one overlapping posting.
    const states: Record<string, Json[]> = {
      a: Array.from({ length: 1251 }, (_, i) => row(i)),
      b: Array.from({ length: 1251 }, (_, i) => row(i + 1250)),
    };
    const facets = [
      {
        facetParameter: "state",
        values: [
          { id: "a", count: 1251 },
          { id: "b", count: 1251 },
        ],
      },
    ];
    const { ctx } = fakeCtx((_u, body) => {
      const { appliedFacets, offset } = obj(body) as {
        appliedFacets: Record<string, string[]>;
        offset: number;
      };
      const id = appliedFacets.state?.[0];
      if (!id)
        return {
          total: 2501,
          jobPostings: Array.from({ length: 20 }, (_, i) => row(offset + i)),
          facets,
        };
      return { total: 1251, jobPostings: states[id]!.slice(offset, offset + 20), facets: [] };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    expect(items).toHaveLength(2501);
    expect(result.complete).toBe(true);
  });

  it("splits a capped slice after its first page when the facet covers it, and pages it fully when not", async () => {
    const run = async (leafCount: number) => {
      const rootOffsets: number[] = [];
      const { ctx } = fakeCtx((_u, body) => {
        const { appliedFacets, offset } = obj(body) as {
          appliedFacets: Record<string, string[]>;
          offset: number;
        };
        const id = appliedFacets.state?.[0];
        if (!id) {
          rootOffsets.push(offset);
          return {
            total: 2000,
            jobPostings: Array.from({ length: 20 }, (_, i) => row(offset + i)),
            facets: [
              {
                facetParameter: "state",
                values: [
                  { id: "a", count: leafCount },
                  { id: "b", count: leafCount },
                ],
              },
            ],
          };
        }
        // The children list every row 0..1999 between them: a covers the first half, b the rest.
        const base = id === "a" ? 0 : 1000;
        return {
          total: 1000,
          jobPostings: Array.from({ length: 20 }, (_, i) => row(base + offset + i)),
          facets: [],
        };
      });
      const { items, result } = await drain(workday.list(src, ctx));
      return { rootOffsets, items, result };
    };
    const covered = await run(1000);
    expect(covered.rootOffsets).toEqual([0]);
    expect(covered.items).toHaveLength(2000);
    expect(covered.result.complete).toBe(true);
  });

  it("splits a capped board by the fewest pages among facets that cover the total, not the largest overlap", async () => {
    const total = 3000;
    const ranges: Record<string, Record<string, [number, number]>> = {
      location: {
        a: [0, 2500],
        b: [250, 2750],
        c: [500, 3000],
        d: [100, 2600],
      },
      family: {
        f1: [0, 1600],
        f2: [1500, 3000],
      },
    };
    const inLeaf = (n: number, param: string, leaf: string) => {
      const [start, end] = ranges[param]![leaf]!;
      return n >= start && n < end;
    };
    const defs = [
      { param: "location", ids: ["a", "b", "c", "d"] },
      { param: "family", ids: ["f1", "f2"] },
    ];
    const { ctx, urls } = fakeCtx((_u, raw) => {
      const body = obj(raw) as { appliedFacets: Record<string, string[]>; offset: number };
      const applied = body.appliedFacets ?? {};
      const subset = Array.from({ length: total }, (_, n) => n).filter((n) =>
        Object.entries(applied).every(([param, ids]) => ids.some((leaf) => inLeaf(n, param, leaf))),
      );
      const facets = defs
        .filter((f) => !applied[f.param])
        .map((f) => ({
          facetParameter: f.param,
          values: f.ids.map((leaf) => ({
            id: leaf,
            count: subset.filter((n) => inLeaf(n, f.param, leaf)).length,
          })),
        }));
      const offset = body.offset;
      return {
        total: subset.length,
        jobPostings: subset.slice(offset, offset + 20).map(row),
        facets,
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(3000);
    expect(result.complete).toBe(true);
    // family's 3,100 rows take 155 pages (+1 root); location's 10,000 overlapping rows recurse
    // through every leaf and take over 500.
    expect(urls.length).toBeLessThan(200);
  });

  it("reads every leaf of a board that reports exactly the cap, which may hide more postings", async () => {
    // 5,000 postings, but the root answers total 2000. `small` sums to 2000 and covers only the first 2,000.
    const ranges: Record<string, Record<string, [number, number]>> = {
      big: {
        b0: [0, 1000],
        b1: [1000, 2000],
        b2: [2000, 3000],
        b3: [3000, 4000],
        b4: [4000, 5000],
      },
      small: { s0: [0, 1000], s1: [1000, 2000] },
    };
    const inLeaf = (n: number, param: string, leaf: string) => {
      const [start, end] = ranges[param]![leaf]!;
      return n >= start && n < end;
    };
    const { ctx } = fakeCtx((_u, raw) => {
      const body = obj(raw) as { appliedFacets: Record<string, string[]>; offset: number };
      const applied = body.appliedFacets ?? {};
      const subset = Array.from({ length: 5000 }, (_, n) => n).filter((n) =>
        Object.entries(applied).every(([param, ids]) => ids.some((leaf) => inLeaf(n, param, leaf))),
      );
      const facets = Object.entries(ranges)
        .filter(([param]) => !applied[param])
        .map(([param, leaves]) => ({
          facetParameter: param,
          values: Object.keys(leaves).map((leaf) => ({
            id: leaf,
            count: subset.filter((n) => inLeaf(n, param, leaf)).length,
          })),
        }));
      return {
        total: Math.min(subset.length, 2000),
        jobPostings: subset.slice(body.offset, body.offset + 20).map(row),
        facets,
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(items).toHaveLength(5000);
    expect(result.complete).toBe(true);
  });

  it("falls back to paging the capped slice when its children cover fewer than 2,000 rows", async () => {
    const rootOffsets: number[] = [];
    const { ctx } = fakeCtx((_u, body) => {
      const { appliedFacets, offset } = obj(body) as {
        appliedFacets: Record<string, string[]>;
        offset: number;
      };
      const id = appliedFacets.state?.[0];
      if (!id) {
        rootOffsets.push(offset);
        return {
          total: 2000,
          jobPostings: Array.from({ length: 20 }, (_, i) => row(offset + i)),
          facets: [
            {
              facetParameter: "state",
              values: [
                { id: "a", count: 20 },
                { id: "b", count: 20 },
              ],
            },
          ],
        };
      }
      return {
        total: 20,
        jobPostings: Array.from({ length: 20 }, (_, i) => row(5000 + (id === "a" ? 0 : 20) + i)),
        facets: [],
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(rootOffsets).toHaveLength(100);
    expect(items).toHaveLength(2040);
    expect(result.complete).toBe(true);
  });

  it("prefers an exact facet partition over a larger overlapping facet", async () => {
    const all = Array.from({ length: 2050 }, (_, i) => row(i));
    const applied: string[] = [];
    const facets = [
      {
        facetParameter: "locationMainGroup",
        values: [
          { id: "a", count: 1600 },
          { id: "b", count: 1400 },
        ],
      },
      {
        facetParameter: "jobFamilyGroup",
        values: [
          { id: "x", count: 1000 },
          { id: "y", count: 1050 },
        ],
      },
    ];
    const { ctx } = fakeCtx((_u, body) => {
      const { offset, appliedFacets } = obj(body) as {
        offset: number;
        appliedFacets: Record<string, string[]>;
      };
      const location = appliedFacets.locationMainGroup?.[0];
      if (location) {
        applied.push(`location:${location}`);
        const base = location === "a" ? 0 : 600;
        const count = location === "a" ? 1600 : 1400;
        return {
          total: count,
          jobPostings: all.slice(base + offset, base + offset + 20),
          facets: [],
        };
      }
      const family = appliedFacets.jobFamilyGroup?.[0];
      if (family) {
        applied.push(`family:${family}`);
        const base = family === "x" ? 0 : 1000;
        const count = family === "x" ? 1000 : 1050;
        return {
          total: count,
          jobPostings: all.slice(base + offset, base + offset + 20),
          facets: [],
        };
      }
      return {
        total: 2050,
        jobPostings: all.slice(offset, offset + 20),
        facets,
      };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(applied).toEqual(expect.arrayContaining(["family:x", "family:y"]));
    expect(applied.some((entry) => entry.startsWith("location:"))).toBe(false);
    expect(new Set(items.map((i) => i.id)).size).toBe(2050);
    expect(items).toHaveLength(2050);
    expect(items.some((i) => i.id === "/job/x/2049")).toBe(true);
    expect(result.complete).toBe(true);
  });

  it("falls back to the largest facet when no facet partitions the total exactly", async () => {
    const all = Array.from({ length: 2050 }, (_, i) => row(i));
    const applied: string[] = [];
    const facets = [
      {
        facetParameter: "locationMainGroup",
        values: [
          { id: "a", count: 1600 },
          { id: "b", count: 1400 },
        ],
      },
    ];
    const { ctx, issues } = fakeCtx((_u, body) => {
      const { offset, appliedFacets } = obj(body) as {
        offset: number;
        appliedFacets: Record<string, string[]>;
      };
      const location = appliedFacets.locationMainGroup?.[0];
      if (location) {
        applied.push(location);
        const base = location === "a" ? 0 : 600;
        const count = location === "a" ? 1600 : 1400;
        return {
          total: count,
          jobPostings: all.slice(base + offset, base + offset + 20),
          facets: [],
        };
      }
      return { total: 2050, jobPostings: all.slice(offset, offset + 20), facets };
    });
    const { items, result } = await drain(workday.list(src, ctx));
    expect(applied).toEqual(expect.arrayContaining(["a", "b"]));
    // The overlapping facet covers 0..1999 between its leaves; the remaining 50 are never reachable.
    expect(items).toHaveLength(2000);
    expect(result.complete).toBe(false);
    expect(issues).toContainEqual({
      code: "pagination",
      message: "Workday listing has 2000 jobs, fewer than reported 2050",
    });
  });

  it("reports an unsplittable capped slice as incomplete and never reads past the 2,000 window", async () => {
    const offsets: number[] = [];
    const { ctx, issues } = fakeCtx((_u, body) => {
      const offset = obj(body).offset as number;
      offsets.push(offset);
      return {
        total: 2000,
        jobPostings: Array.from({ length: 20 }, (_, i) => row(offset + i)),
        facets: [],
      };
    });
    const { result } = await drain(workday.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues[0]?.code).toBe("pagination");
    expect(Math.max(...offsets)).toBe(1980);
  });

  it("ignores the relative posted date in the fingerprint and maps detail", () => {
    const a = workday.fingerprint!({ title: "t", postedOn: "Posted Today" });
    expect(a).toEqual(workday.fingerprint!({ title: "t", postedOn: "Posted 3 Days Ago" }));
    const detail = fixture("workday-detail");
    const job = workday.map({ id: "/job/x/1", listing: list.jobPostings[0]!, detail }, src);
    expect(job).toMatchObject({
      title: "Lead Warehouse Worker",
      requisitionId: "R0000476959",
      employmentType: "Full time",
      postedAt: "2026-10-23",
    });
    expect(job.locations[0]?.countryCode).toBe("US");
    expect(job.description).toContain("pay range");
  });

  it("maps remoteType into workMode when its label is known and keeps listing bullets", () => {
    const detail = fixture("workday-detail");
    const info = obj(obj(detail).jobPostingInfo);
    const listing = list.jobPostings[1]!;
    const job = workday.map(
      {
        id: "/job/x/1",
        listing,
        detail: { ...obj(detail), jobPostingInfo: { ...info, remoteType: "Hybrid" } },
      },
      src,
    );
    expect(job.workMode).toBe("hybrid");
    expect(job.extras).toMatchObject({
      remoteType: "Hybrid",
      bulletFields: ["261009486"],
    });
    const unknown = workday.map(
      {
        id: "/job/x/1",
        listing,
        detail: { ...obj(detail), jobPostingInfo: { ...info, remoteType: "Field" } },
      },
      src,
    );
    expect(unknown.workMode).toBeUndefined();
    expect(unknown.extras.remoteType).toBe("Field");
  });

  it("treats a posting the API no longer has (404) as gone, and other failures as failures", async () => {
    const failing = (status: number): CollectContext => ({
      http: {
        getJson: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
        postJson: async () => fail("no POST"),
        getText: async () => fail("no text"),
      },
      maxPostings: 1000,
      record() {},
    });
    const posting = { id: "/job/x/nonexistent_R999999999", listing: {} };
    await expect(workday.detail?.(src, posting, failing(404))).rejects.toBeInstanceOf(PostingGone);
    await expect(workday.detail?.(src, posting, failing(500))).rejects.toThrow("HTTP 500");
  });

  it("does not carry the primary country hint onto additional locations", () => {
    const detail = fixture("workday-detail");
    const info = obj(obj(detail).jobPostingInfo);
    const job = workday.map(
      {
        id: "/job/x/1",
        listing: list.jobPostings[0]!,
        detail: {
          ...obj(detail),
          jobPostingInfo: { ...info, additionalLocations: ["Toronto, ON", "Vancouver, BC"] },
        },
      },
      src,
    );
    expect(job.locations[0]).toMatchObject({ primary: true, countryCode: "US" });
    expect(job.locations[1]).toEqual({ text: "Toronto, ON" });
    expect(job.locations[2]).toEqual({ text: "Vancouver, BC" });
  });

  it("takes the country code from the requisition location's alpha-2, else from the country name", () => {
    const detail = fixture("workday-detail");
    const info = obj(obj(detail).jobPostingInfo);
    const reqLoc = obj(info.jobRequisitionLocation);
    const id = "/job/x/1";
    const coded = workday.map({ id, listing: list.jobPostings[0]!, detail }, src);
    expect(coded.locations[0]).toMatchObject({ primary: true, countryCode: "US" });

    // No requisition location: the posting's country name is the only structured country.
    const named = workday.map(
      {
        id,
        listing: list.jobPostings[0]!,
        detail: { ...obj(detail), jobPostingInfo: { ...info, jobRequisitionLocation: null } },
      },
      src,
    );
    expect(named.locations[0]?.countryCode).toBe("US");

    // The alpha-2 code wins over a name when the source states both.
    const alpha2 = workday.map(
      {
        id,
        listing: list.jobPostings[0]!,
        detail: {
          ...obj(detail),
          jobPostingInfo: {
            ...info,
            jobRequisitionLocation: {
              ...reqLoc,
              country: { ...obj(reqLoc.country), alpha2Code: "CA" },
            },
          },
        },
      },
      src,
    );
    expect(alpha2.locations[0]?.countryCode).toBe("CA");
  });
});

describe("oraclecloud", () => {
  const src = source("oraclecloud", "eluq.fa.us2.oraclecloud.com", { siteNumber: "CX_2001" });
  const rowsFx = obj((obj(fixture("oraclecloud-list")).items as Json[])[0])
    .requisitionList as Json[];
  const siteOfUrl = (url: string) => /siteNumber=([^,]+)/.exec(url)?.[1];
  const emptyBoard = { items: [{ TotalJobsCount: 0, requisitionList: [] }] };
  /**
   * Serves `total` postings for CX_2001 in pages, like the finder (200 per page, capped at 10,000).
   * Any other site, including the sentinel probe, sees an empty board.
   */
  const pages = (total: number) =>
    fakeCtx((url) => {
      if (siteOfUrl(url) !== "CX_2001") return emptyBoard;
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      const rowsAt = offset < total ? Math.min(200, total - offset) : 0;
      const requisitionList = Array.from({ length: rowsAt }, (_, i) => ({
        ...obj(rowsFx[0]),
        Id: String(offset + i),
      }));
      return { items: [{ TotalJobsCount: total, requisitionList }] };
    });
  const realCalls = (urls: string[]) => urls.filter((u) => siteOfUrl(u) === "CX_2001");
  const probeCalls = (urls: string[]) => urls.filter((u) => siteOfUrl(u) !== "CX_2001");

  it("pages the finder until TotalJobsCount and keeps rows untouched", async () => {
    const { ctx, urls } = pages(450);
    const { items, result } = await drain(oraclecloud.list(src, ctx));
    expect(realCalls(urls)).toHaveLength(3);
    expect(realCalls(urls)[0]).toContain(
      "finder=findReqs;siteNumber=CX_2001,limit=200,offset=0,keyword=,sortBy=POSTING_DATES_DESC,facetsList=NONE",
    );
    expect(items).toHaveLength(450);
    expect(items[0]?.listing).toEqual({ ...obj(rowsFx[0]), Id: "0" });
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("probes an impossible siteNumber once and proceeds when the answer differs", async () => {
    const { ctx, urls } = pages(250);
    await drain(oraclecloud.list(src, ctx));
    expect(probeCalls(urls)).toHaveLength(1);
    expect(probeCalls(urls)[0]).toContain("siteNumber=CX_TALLO_NO_SUCH_SITE,limit=1,offset=0");
  });

  it("refuses a configured site that answers like the host default", async () => {
    const same = fakeCtx(() => ({ items: [{ TotalJobsCount: 2, requisitionList: rowsFx }] }));
    await expect(drain(oraclecloud.list(src, same.ctx))).rejects.toThrow(/defaultSite/);
    await expect(drain(oraclecloud.list(src, same.ctx))).rejects.toBeInstanceOf(SchemaError);
  });

  it("lists a distinct site that shares only the newest requisition Id with the host default", async () => {
    const first = { ...obj(rowsFx[0]), Id: "NEWEST" };
    const board = fakeCtx((url) =>
      siteOfUrl(url) === "CX_2001"
        ? { items: [{ TotalJobsCount: 1, requisitionList: [first] }] }
        : { items: [{ TotalJobsCount: 3196, requisitionList: [first] }] },
    );
    const { items, result } = await drain(oraclecloud.list(src, board.ctx));
    expect(items).toHaveLength(1);
    expect(result.complete).toBe(true);
  });

  it("lists a distinct site whose total equals the host default but whose newest requisition differs", async () => {
    const board = fakeCtx((url) =>
      siteOfUrl(url) === "CX_2001"
        ? { items: [{ TotalJobsCount: 1, requisitionList: [{ ...obj(rowsFx[0]), Id: "A" }] }] }
        : { items: [{ TotalJobsCount: 3196, requisitionList: [{ ...obj(rowsFx[0]), Id: "B" }] }] },
    );
    const { items } = await drain(oraclecloud.list(src, board.ctx));
    expect(items).toHaveLength(1);
  });

  it("checks the host default before yielding after an empty first page", async () => {
    const fallback = { Id: "DEFAULT", Title: "Host default job" };
    const { ctx, urls } = fakeCtx((url) => {
      if (siteOfUrl(url) !== "CX_2001")
        return { items: [{ TotalJobsCount: 450, requisitionList: [fallback] }] };
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      return {
        items: [{ TotalJobsCount: 450, requisitionList: offset === 0 ? [] : [fallback] }],
      };
    });
    await expect(oraclecloud.list(src, ctx).next()).rejects.toThrow(/defaultSite/);
    expect(realCalls(urls)).toHaveLength(2);
    expect(probeCalls(urls)).toHaveLength(1);
  });

  it("lists a host-default site only when the source acknowledges it", async () => {
    const acknowledged = source("oraclecloud", "eluq.fa.us2.oraclecloud.com", {
      siteNumber: "CX_2001",
      defaultSite: true,
    });
    const same = fakeCtx(() => ({ items: [{ TotalJobsCount: 2, requisitionList: rowsFx }] }));
    const { items, result } = await drain(oraclecloud.list(acknowledged, same.ctx));
    expect(items).toHaveLength(rowsFx.length);
    expect(result.complete).toBe(true);
    expect(probeCalls(same.urls)).toHaveLength(0);
  });

  it("does not probe an empty board, where the default cannot be told apart", async () => {
    const { ctx, urls } = fakeCtx(() => emptyBoard);
    const { items } = await drain(oraclecloud.list(src, ctx));
    expect(items).toEqual([]);
    expect(probeCalls(urls)).toHaveLength(0);
  });

  it("reports a board over the 10,000 cap as incomplete, never closable", async () => {
    const { ctx, issues } = pages(11790);
    const { result } = await drain(oraclecloud.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues[0]?.code).toBe("pagination");
  });

  /**
   * A board of `listed` postings (ids 0.. newest first) that counts `counted` (or `counts(order)`). `unlisted` ids are
   * never listed in any order; `edge` drops the row at that position of the newest-first listing at 200 a page, as the
   * finder does when a row slips across a page edge.
   */
  function finder(
    listed: number,
    counted: number,
    opts: { unlisted?: number[]; edge?: number; ascCount?: number } = {},
  ) {
    return fakeCtx((url) => {
      if (siteOfUrl(url) !== "CX_2001") return emptyBoard;
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      const limit = Number(/limit=(\d+)/.exec(url)?.[1]);
      const asc = url.includes("sortBy=POSTING_DATES_ASC");
      const ids = Array.from({ length: listed }, (_, i) => i).filter(
        (n) => !opts.unlisted?.includes(n),
      );
      const order = asc ? ids.reverse() : ids;
      const page = order
        .slice(offset, offset + limit)
        .filter((_, i) => asc || limit !== 200 || offset + i !== opts.edge);
      return {
        items: [
          {
            TotalJobsCount: asc ? (opts.ascCount ?? counted) : counted,
            requisitionList: page.map((n) => ({ Id: String(n), Title: `Job ${n}` })),
          },
        ],
      };
    });
  }
  const calls = (urls: string[]) =>
    realCalls(urls).map(
      (url) =>
        `${/sortBy=POSTING_DATES_(\w+)/.exec(url)?.[1]}:${/offset=(\d+)/.exec(url)?.[1]}/${/limit=(\d+)/.exec(url)?.[1]}`,
    );

  it("reads a whole board once when it lists every counted posting", async () => {
    const { ctx, urls } = finder(450, 450);
    const { result } = await drain(oraclecloud.list(src, ctx));
    expect(calls(urls)).toEqual(["DESC:0/200", "DESC:200/200", "DESC:400/200"]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("is complete when both orders list exactly the same set, a row short of the count", async () => {
    const { ctx, urls, issues } = finder(451, 451, { unlisted: [250] });
    const { items, result } = await drain(oraclecloud.list(src, ctx));
    expect(calls(urls)).toEqual([
      "DESC:0/200",
      "DESC:200/200",
      "DESC:400/200",
      "ASC:0/199",
      "ASC:199/199",
      "ASC:398/199",
    ]);
    expect(items).toHaveLength(450);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(issues).toEqual([]);
  });

  it("is complete when the passes together list every counted posting though newest-first repeated rows", async () => {
    // Like ibnjjb: the finder serves two postings twice, and the 200-row newest-first pass spends its page
    // budget on those repeats, leaving two distinct postings unlisted; the 199-row oldest-first pass covers them.
    const all = Array.from({ length: 450 }, (_, i) => String(i));
    const { ctx, issues } = fakeCtx((url) => {
      if (siteOfUrl(url) !== "CX_2001") return emptyBoard;
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      const limit = Number(/limit=(\d+)/.exec(url)?.[1]);
      const asc = url.includes("sortBy=POSTING_DATES_ASC");
      const order = asc ? [...all].reverse() : all;
      const page = order.slice(offset, offset + limit).map((postingId) => ({ Id: postingId }));
      if (!asc && limit === 200 && offset === 0) page[40] = { Id: "0" };
      if (!asc && limit === 200 && offset === 200) page[33] = { Id: "200" };
      return { items: [{ TotalJobsCount: 450, requisitionList: page }] };
    });
    const { items, result } = await drain(oraclecloud.list(src, ctx));
    expect(items).toHaveLength(450);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(issues).toEqual([]);
  });

  it("is complete when a row lost at a page edge shows up in the other order", async () => {
    const { ctx, issues } = finder(450, 450, { edge: 399 });
    const { items, result } = await drain(oraclecloud.list(src, ctx));
    // The union holds every counted posting, so nothing is missing.
    expect(new Set(items.map((i) => i.id)).size).toBe(450);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(issues).toEqual([]);
  });

  it("is incomplete when the union is short of an unchanged count", async () => {
    // 250 is counted but never served; each order also drops a different row at a page edge, so the union
    // holds 449 of 450 and the passes disagree.
    const { ctx, issues } = fakeCtx((url) => {
      if (siteOfUrl(url) !== "CX_2001") return emptyBoard;
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      const limit = Number(/limit=(\d+)/.exec(url)?.[1]);
      const asc = url.includes("sortBy=POSTING_DATES_ASC");
      const ids = Array.from({ length: 450 }, (_, i) => i).filter(
        (n) => ![250, asc ? 101 : 100].includes(n),
      );
      const order = asc ? ids.reverse() : ids;
      return {
        items: [
          {
            TotalJobsCount: 450,
            requisitionList: order
              .slice(offset, offset + limit)
              .map((n) => ({ Id: String(n), Title: `Job ${n}` })),
          },
        ],
      };
    });
    const { result } = await drain(oraclecloud.list(src, ctx));
    expect(result).toEqual({ complete: false, emptyIsAuthoritative: false });
    expect(issues.at(-1)?.message).toMatch(/448 newest first, 448 oldest first, 449 in all/);
  });

  it("is incomplete when the unlisted share is over 1% of the count", async () => {
    const unlisted = Array.from({ length: 10 }, (_, i) => 100 + i);
    const { ctx, issues } = finder(460, 460, { unlisted });
    const { result } = await drain(oraclecloud.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.code).toBe("pagination");
  });

  it("never takes the newest-first pass alone as whole when the count moved during it", async () => {
    // 450 counted at offset 0, then a posting is withdrawn: later pages count 449 and shift by one row.
    const { ctx, issues } = fakeCtx((url) => {
      if (siteOfUrl(url) !== "CX_2001") return emptyBoard;
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      const limit = Number(/limit=(\d+)/.exec(url)?.[1]);
      const asc = url.includes("sortBy=POSTING_DATES_ASC");
      const before = offset === 0 && !asc;
      const ids = Array.from({ length: 450 }, (_, i) => i).filter((n) => before || n !== 100);
      const order = asc ? ids.reverse() : ids;
      return {
        items: [
          {
            TotalJobsCount: before ? 450 : 449,
            requisitionList: order
              .slice(offset, offset + limit)
              .map((n) => ({ Id: String(n), Title: `Job ${n}` })),
          },
        ],
      };
    });
    const { result } = await drain(oraclecloud.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toMatch(/counts 450\/449/);
  });

  it("is incomplete when the count changes between the two passes", async () => {
    const { ctx, issues } = finder(451, 451, { unlisted: [250], ascCount: 452 });
    const { result } = await drain(oraclecloud.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toMatch(/counts 451\/452/);
  });

  it("bounds requests at the cap even when every page is unexpectedly empty", async () => {
    const { ctx, urls, issues } = fakeCtx((url) =>
      siteOfUrl(url) === "CX_2001"
        ? { items: [{ TotalJobsCount: 20000, requisitionList: [] }] }
        : emptyBoard,
    );
    const { items, result } = await drain(oraclecloud.list(src, ctx));
    expect(items).toEqual([]);
    expect(realCalls(urls)).toHaveLength(50);
    expect(realCalls(urls).at(-1)).toContain("offset=9800");
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toContain("caps at 10000");
  });

  it("treats an empty board as complete but not authoritative", async () => {
    const { ctx } = fakeCtx(() => emptyBoard);
    const { items, result } = await drain(oraclecloud.list(src, ctx));
    expect(items).toEqual([]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("treats a malformed response as a failed run, not an empty board", async () => {
    const { ctx } = fakeCtx(() => ({ unexpected: true }));
    await expect(drain(oraclecloud.list(src, ctx))).rejects.toThrow(/Expected array/);
  });

  it("rejects a response without TotalJobsCount", async () => {
    const { ctx } = fakeCtx(() => ({ items: [{ requisitionList: rowsFx }] }));
    await expect(drain(oraclecloud.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
  });

  it("rejects a requisition without an Id", async () => {
    const { ctx } = fakeCtx(() => ({
      items: [{ TotalJobsCount: 1, requisitionList: [{ Title: "No id" }] }],
    }));
    await expect(drain(oraclecloud.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
  });

  it("rejects a detail response with no items", async () => {
    const { ctx } = fakeCtx(() => ({ items: [] }));
    await expect(oraclecloud.detail!(src, { id: "1", listing: null }, ctx)).rejects.toBeInstanceOf(
      SchemaError,
    );
  });

  it("fetches detail by id and maps the posting from fixtures", async () => {
    const envelope = fixture("oraclecloud-detail");
    const detail = (obj(envelope).items as Json[])[0];
    const { ctx, urls } = fakeCtx(() => envelope);
    await oraclecloud.detail!(src, { id: "210574363", listing: null }, ctx);
    expect(urls[0]).toContain('finder=ById;Id="210574363",siteNumber=CX_2001');

    const job = oraclecloud.map(
      { id: "210574363", listing: rowsFx[0]!, detail },
      source("oraclecloud", "jpmc.fa.oraclecloud.com", { siteNumber: "CX_1001" }),
    );
    expect(job).toMatchObject({
      postingId: "210574363",
      applyUrl:
        "https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210574363",
      employmentType: "Full time",
      team: "Advisors",
      postedAt: "2026-10-23T20:16:52+00:00",
    });
    expect(job.title).toContain("Private Client Advisor");
    // The source says "Lexington, KY, United States" and states the country; no region is read from the text.
    expect(job.locations[0]).toMatchObject({
      primary: true,
      countryCode: "US",
      text: "Lexington, KY, United States",
    });
    expect(job.locations[0]?.region).toBeUndefined();
    expect(job.description.length).toBeGreaterThan(300);
    expect(job.description).not.toContain("<");
    expect(job.extras).toMatchObject({
      businessUnit: "Consumer & Community Banking",
      contentLocale: "en",
      jobFunctionCode: "CLM",
      requisitionType: "Professional",
      addressLine1: "3645 Harrodsburg Rd",
      locationName: "53405-513405 Palomar Center",
      postalCode: "40513",
    });
  });

  it("keeps structured schedule, education, assignment and flex-field values in extras", () => {
    const detail = obj(arr(obj(fixture("oraclecloud-detail")).items)[0]);
    const job = oraclecloud.map(
      {
        id: "210574363",
        listing: rowsFx[0]!,
        detail: {
          ...detail,
          RequisitionType: "Professional",
          ContentLocale: "en",
          JobFunctionCode: "CLM",
          JobLevel: "IC3",
          StudyLevel: "Bachelor's Degree",
          ContractType: "Fixed Term",
          DomesticTravelRequired: false,
          InternationalTravelRequired: true,
          NumberOfOpenings: 2,
          WorkMonths: 12,
          WorkDays: "Mon-Fri",
          WorkHours: "9-5",
          WorkerType: "Regular",
          Organization: "Consumer Banking",
          LegalEmployer: "JPMorgan Chase Bank, N.A.",
          OtherRequisitionTitle: "PCA",
          requisitionFlexFields: [
            { Prompt: "Hire Eligibility", Value: "Internal and External", ControlType: "Single" },
            { Prompt: "Long note", Value: "x".repeat(600), ControlType: "TextArea" },
          ],
          skills: [
            { Skill: "Cloud Architecture", SkillId: "1", SectionName: "Skills" },
            { Skill: "Cloud Architecture", SkillId: "2" },
          ],
        },
      },
      src,
    );
    expect(job.extras).toMatchObject({
      requisitionType: "Professional",
      contentLocale: "en",
      jobFunctionCode: "CLM",
      jobLevel: "IC3",
      studyLevel: "Bachelor's Degree",
      contractType: "Fixed Term",
      domesticTravelRequired: false,
      internationalTravelRequired: true,
      numberOfOpenings: 2,
      workMonths: 12,
      workDays: "Mon-Fri",
      workHours: "9-5",
      workerType: "Regular",
      organization: "Consumer Banking",
      legalEmployer: "JPMorgan Chase Bank, N.A.",
      otherRequisitionTitle: "PCA",
      flexFields: { "Hire Eligibility": "Internal and External" },
      skills: ["Cloud Architecture"],
    });
    expect(obj(job.extras.flexFields)).not.toHaveProperty("Long note");
    const fallback = oraclecloud.map(
      {
        id: "210574363",
        listing: { ...obj(rowsFx[0]), WorkDurationMonths: 6, WorkDurationYears: 1 },
        detail: { ...detail, WorkMonths: null, WorkYears: null },
      },
      src,
    );
    expect(fallback.extras).toMatchObject({ workMonths: 6, workYears: 1 });
  });

  it("maps secondary locations from the listing", () => {
    const withSecondary = rowsFx.find((r) => arr(obj(r).secondaryLocations).length > 0)!;
    const job = oraclecloud.map({ id: "1", listing: withSecondary }, src);
    expect(job.locations.length).toBeGreaterThan(1);
  });

  it("maps the structured work location's city for the primary place, never Region1/Region2", () => {
    const detail = (obj(fixture("oraclecloud-detail")).items as Json[])[0];
    const job = oraclecloud.map({ id: "210574363", listing: rowsFx[0]!, detail }, src);
    expect(job.locations[0]).toMatchObject({ primary: true, city: "Lexington" });
    // Region1 "Fayette" and Region2 "KY" are district codes, not ISO regions, so no region is set.
    expect(job.locations[0]?.region).toBeUndefined();
    const withSecondary = rowsFx.find((r) => arr(obj(r).secondaryLocations).length > 0)!;
    const secondary = oraclecloud.map({ id: "1", listing: withSecondary }, src);
    expect(secondary.locations[1]?.city).toBeUndefined();
  });

  it("ignores per-query relevancy in the fingerprint", () => {
    const row = obj(rowsFx[0]);
    expect(oraclecloud.fingerprint!({ ...row, Relevancy: 1 })).toEqual(
      oraclecloud.fingerprint!({ ...row, Relevancy: 99 }),
    );
  });

  it("rejects hosts outside the Oracle recruiting pods and missing site numbers", () => {
    expect(() =>
      oraclecloud.validate(source("oraclecloud", "evil.example.com", { siteNumber: "CX_1" })),
    ).toThrow(/oraclecloud/);
    expect(() =>
      oraclecloud.validate(source("oraclecloud", "x.oraclecloud.com", { siteNumber: "CX_1" })),
    ).toThrow(/oraclecloud/);
    expect(() =>
      oraclecloud.validate(source("oraclecloud", "jpmc.fa.oraclecloud.com", {})),
    ).toThrow(/siteNumber/);
  });

  const allowed = (host: string) =>
    oraclecloud.hosts.some((p) => host.endsWith(p.slice(1)) && host.length >= p.length);
  it("allows the extra pod hosts through the platform allowlist and refuses unrelated hosts", () => {
    expect(allowed("eofd.fa.us6.oraclecloud.com")).toBe(true);
    expect(allowed("ebcs.fa.em2.oraclecloud.com")).toBe(true);
    expect(allowed("eofd.fa.us9.oraclecloud.com")).toBe(false);
    expect(allowed("eofd.fa.us6.oraclecloud.com.evil.example")).toBe(false);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eofd.fa.us9.oraclecloud.com", { siteNumber: "CX_1" }),
      ),
    ).toThrow(/oraclecloud/);
  });

  it("validates partition keys, date ranges and facet id lists", () => {
    const partition = source("oraclecloud", "eluq.fa.us2.oraclecloud.com/2020-2021", {
      siteNumber: "CX_2001",
      postingStartDate: "2020-01-01",
      postingEndDate: "2021-12-31",
      selectedLocationsFacet: "100000008868300;100000008867806",
      selectedCategoriesFacet: "300000009146085",
      selectedOrganizationsFacet: "300000016409066;300000016409732",
    });
    expect(() => oraclecloud.validate(partition)).not.toThrow();
    expect(requestHosts(partition)).toEqual(["fa.us2.oraclecloud.com"]);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/", { siteNumber: "CX_2001" }),
      ),
    ).toThrow(/partition/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a/b", { siteNumber: "CX_2001" }),
      ),
    ).toThrow(/partition/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a", {
          siteNumber: "CX_2001",
          postingStartDate: "2020-1-1",
        }),
      ),
    ).toThrow(/postingStartDate/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a", {
          siteNumber: "CX_2001",
          postingStartDate: "2020-02-31",
        }),
      ),
    ).toThrow(/postingStartDate/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a", {
          siteNumber: "CX_2001",
          postingStartDate: "2022-01-01",
          postingEndDate: "2021-12-31",
        }),
      ),
    ).toThrow(/after/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a", {
          siteNumber: "CX_2001",
          selectedLocationsFacet: "TX",
        }),
      ),
    ).toThrow(/selectedLocationsFacet/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a", {
          siteNumber: "CX_2001",
          selectedCategoriesFacet: "1;",
        }),
      ),
    ).toThrow(/selectedCategoriesFacet/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "eluq.fa.us2.oraclecloud.com/a", {
          siteNumber: "CX_2001",
          selectedOrganizationsFacet: "orgs",
        }),
      ),
    ).toThrow(/selectedOrganizationsFacet/);
  });

  it("sends partition filters in the finder query and keeps the host in detail and apply URLs", async () => {
    const partition = source("oraclecloud", "eluq.fa.us2.oraclecloud.com/2020-2021", {
      siteNumber: "CX_2001",
      defaultSite: true,
      postingStartDate: "2020-01-01",
      postingEndDate: "2021-12-31",
      selectedLocationsFacet: "100000008868300;100000008867806",
      selectedCategoriesFacet: "300000009146085",
      selectedOrganizationsFacet: "300000016409066;300000016409732",
    });
    const { ctx, urls } = pages(250);
    const { items, result } = await drain(oraclecloud.list(partition, ctx));
    expect(items).toHaveLength(250);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(realCalls(urls)).toHaveLength(2);
    expect(realCalls(urls)[0]).toContain(
      "https://eluq.fa.us2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions?",
    );
    expect(realCalls(urls)[0]).toContain(
      "postingStartDate=2020-01-01,postingEndDate=2021-12-31,selectedLocationsFacet=100000008868300;100000008867806,selectedCategoriesFacet=300000009146085,selectedOrganizationsFacet=300000016409066;300000016409732",
    );
    const envelope = fixture("oraclecloud-detail");
    const detailCtx = fakeCtx(() => envelope);
    await oraclecloud.detail!(partition, { id: "210574363", listing: null }, detailCtx.ctx);
    expect(detailCtx.urls[0]).toContain(
      "https://eluq.fa.us2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?",
    );
    const detail = (obj(envelope).items as Json[])[0];
    const job = oraclecloud.map({ id: "210574363", listing: rowsFx[0]!, detail }, partition);
    expect(job.applyUrl).toContain(
      "https://eluq.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2001/job/210574363",
    );
  });

  it("fails fast when a partition exceeds the finder cap", async () => {
    const partition = source("oraclecloud", "eluq.fa.us2.oraclecloud.com/2020-2021", {
      siteNumber: "CX_2001",
      defaultSite: true,
      postingStartDate: "2020-01-01",
      postingEndDate: "2021-12-31",
    });
    const { ctx, urls, issues } = pages(11790);
    const { items, result } = await drain(oraclecloud.list(partition, ctx));
    expect(items).toEqual([]);
    expect(result).toEqual({ complete: false, emptyIsAuthoritative: false });
    expect(realCalls(urls)).toHaveLength(1);
    expect(issues).toEqual([
      {
        code: "pagination",
        message:
          "Oracle Cloud partition eluq.fa.us2.oraclecloud.com/2020-2021 has 11790 postings, over the 10000 cap",
        retryable: false,
      },
    ]);
  });

  it("accepts the three seeded pod shapes and rejects a non-boolean defaultSite", () => {
    for (const key of [
      "jpmc.fa.oraclecloud.com",
      "eeho.fa.us2.oraclecloud.com",
      "fa-evmr-saasfaprod1.fa.ocs.oraclecloud.com",
      "eofd.fa.us6.oraclecloud.com",
      "ebcs.fa.em2.oraclecloud.com",
      "hccz.fa.em3.oraclecloud.com",
      "efds.fa.em5.oraclecloud.com",
      "enterpriseplatform.dell.com",
    ])
      expect(() =>
        oraclecloud.validate(source("oraclecloud", key, { siteNumber: "CX_1" })),
      ).not.toThrow();
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "x.enterpriseplatform.dell.com", { siteNumber: "CX_1" }),
      ),
    ).toThrow(/oraclecloud/);
    expect(() =>
      oraclecloud.validate(
        source("oraclecloud", "jpmc.fa.oraclecloud.com", {
          siteNumber: "CX_1",
          defaultSite: "yes",
        }),
      ),
    ).toThrow(/defaultSite/);
  });
});

describe("recruitee", () => {
  const src = source("recruitee", "deephealth");
  it("lists every offer from one request, untouched", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("recruitee-list"));
    const { items, result } = await drain(recruitee.list(src, ctx));
    expect(urls).toEqual(["https://deephealth.recruitee.com/api/offers/"]);
    expect(items).toHaveLength(2);
    expect(items[0]?.id).toBe("2824483");
    expect(obj(items[0]?.listing).careers_apply_url).toBeTruthy();
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });
  it("maps structured fields, string salary amounts and the stated interval", async () => {
    const { ctx } = fakeCtx(() => fixture("recruitee-list"));
    const { items } = await drain(recruitee.list(src, ctx));
    const job = recruitee.map(items[0]!, src);
    expect(job.title).toBe("Clinical Research Scientist");
    expect(job.compensation).toEqual([
      { min: 110000, max: 130000, currency: "USD", interval: "year", component: "base" },
    ]);
    expect(job.employmentType).toBe("fulltime_permanent");
    expect(job.postedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
    expect(job.description.length).toBeGreaterThan(300);
    expect(job.locations.length).toBeGreaterThan(0);
    expect(job.extras.experience_code).toBeTruthy();
    expect(job.experience).toEqual([]);
    // remote and hybrid are both flagged: no single work mode is stated
    expect(job.workMode).toBeUndefined();
  });
  it("has no pay when the source states none, and an unstated interval is unknown", async () => {
    const { ctx } = fakeCtx(() => fixture("recruitee-list"));
    const { items } = await drain(recruitee.list(src, ctx));
    const job = recruitee.map(items[1]!, src);
    expect(job.compensation).toEqual([]);
    expect(job.workMode).toBe("hybrid");
    expect(job.locations[0]).toMatchObject({ city: "Amsterdam", countryCode: "NL", primary: true });
    const listing = {
      ...obj(items[1]?.listing),
      salary: { min: "3500", max: "4200", period: null, currency: "EUR" },
    };
    const priced = recruitee.map({ id: "x", listing }, src);
    expect(priced.compensation).toEqual([
      { min: 3500, max: 4200, currency: "EUR", interval: "unknown", component: "base" },
    ]);
  });
  it("falls back to the offer-level place when a listed location has no name or city", () => {
    const listing = {
      title: "t",
      location: "Krakow, Malopolskie, Poland",
      city: "Krakow",
      country: "Poland",
      country_code: "PL",
      locations: [{ id: 1, state: "Malopolskie", country: "Poland", country_code: "PL" }],
    };
    const job = recruitee.map({ id: "x", listing }, src);
    expect(job.locations).toHaveLength(1);
    expect(job.locations[0]).toMatchObject({ city: "Krakow", countryCode: "PL" });
  });
  it("rejects impossible calendar dates in offer dates", async () => {
    const { ctx } = fakeCtx(() => fixture("recruitee-list"));
    const { items } = await drain(recruitee.list(src, ctx));
    const base = obj(items[0]!.listing);
    for (const bad of [
      "2026-02-30 12:00:00 UTC",
      "2026-13-01 12:00:00 UTC",
      "2026-01-01 25:00:00 UTC",
    ]) {
      const job = recruitee.map(
        {
          id: "x",
          listing: {
            ...base,
            published_at: bad,
            created_at: bad,
            updated_at: bad,
            close_at: bad,
          },
        },
        src,
      );
      expect(job.postedAt).toBeUndefined();
      expect(job.updatedAt).toBeUndefined();
      expect(job.expiresAt).toBeUndefined();
      expect(job.extras.createdAt).toBeUndefined();
    }
  });
  it("treats an empty board as authoritative and a malformed response as a failed run", async () => {
    const empty = fakeCtx(() => ({ offers: [] }));
    const { items, result } = await drain(recruitee.list(src, empty.ctx));
    expect(items).toHaveLength(0);
    expect(result.emptyIsAuthoritative).toBe(true);
    const bad = fakeCtx(() => ({ error: "nope" }));
    await expect(drain(recruitee.list(src, bad.ctx))).rejects.toThrow(SchemaError);
  });
  it("ignores display order in the fingerprint and rejects bad keys", () => {
    const a = recruitee.fingerprint?.({ id: 1, position: 1, title: "t" });
    const b = recruitee.fingerprint?.({ id: 1, position: 9, title: "t" });
    expect(a).toEqual(b);
    expect(() => platformFor(source("recruitee", "a.evil.com"))).toThrow(/Invalid/);
  });
});
