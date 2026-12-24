import { readFileSync } from "node:fs";
import type { CollectContext, Json, RawPosting } from "@tallo/contracts";
import { obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { breezy, gem, PostingGone, pinpoint, rippling, SchemaError } from "../src/index.ts";
import { drain, fakeCtx, fixture, source } from "./helpers.ts";

const text = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("rippling", () => {
  const src = source("rippling", "rippling");
  const list = fixture("rippling-list") as Json[];

  it("lists every posting in one request and collapses rows repeated per place", async () => {
    const repeated = [list[0] as Json, list[1] as Json, list[1] as Json];
    const { ctx, urls } = fakeCtx(() => repeated);
    const { items, result } = await drain(rippling.list(src, ctx));
    expect(urls).toEqual(["https://api.rippling.com/platform/api/ats/v1/board/rippling/jobs"]);
    expect(items.map((i) => i.id)).toEqual([
      "46b4af52-824b-4803-be84-e8ed57bd33a1",
      "bfd0490f-784b-4611-8721-c1eee7716ba7",
    ]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("accepts an empty board but rejects unexpected shapes", async () => {
    const empty = fakeCtx(() => []);
    const { items, result } = await drain(rippling.list(src, empty.ctx));
    expect(items).toEqual([]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
    const bad = fakeCtx(() => ({ jobs: [] }));
    await expect(drain(rippling.list(src, bad.ctx))).rejects.toThrow(SchemaError);
    const noId = fakeCtx(() => [{ name: "x" }]);
    await expect(drain(rippling.list(src, noId.ctx))).rejects.toThrow(SchemaError);
  });

  it("maps listing and detail, with pay only from the detail's stated bands", () => {
    const row = list[1] as Json;
    const detail = fixture("rippling-detail") as Record<string, Json>;
    const job = rippling.map({ id: "x", listing: row, detail }, src);
    expect(job.title).toBe("Associate Customer Success Manager");
    expect(job.url).toContain("https://ats.rippling.com/rippling/jobs/");
    expect(job.description).toContain("Customer Success Manager");
    expect(job.department).toBe("Technical Account Management");
    expect(job.employmentType).toBe("Salaried, full-time");
    expect(job.workMode).toBeUndefined();
    expect(job.postedAt).toBe("2025-12-08T12:00:01.014000-08:00");
    expect(job.locations).toEqual([{ text: "Remote (United States)", primary: true }]);
    expect(job.compensation).toEqual([
      {
        min: 85000,
        max: 105000,
        currency: "USD",
        interval: "year",
        component: "base",
        region: "US Tier 2",
      },
      {
        min: 80000,
        max: 100000,
        currency: "USD",
        interval: "year",
        component: "base",
        region: "US Tier 3",
      },
    ]);
  });

  it("maps without detail and keeps place labels as locations", () => {
    const row = list[1] as Json;
    const bare = rippling.map({ id: "x", listing: row }, src);
    expect(bare.title).toBe("Associate Customer Success Manager");
    expect(bare.locations).toEqual([{ text: "Remote (United States)", primary: true }]);
    expect(bare.workMode).toBeUndefined();
    expect(bare.department).toBe("Technical Account Management");
    expect(bare.description).toBe("");
    expect(bare.compensation).toEqual([]);
    const detail = fixture("rippling-detail") as Record<string, Json>;
    const mapped = rippling.map(
      {
        id: "x",
        listing: row,
        detail: {
          ...detail,
          workLocations: ["New York, NY", "Remote (United States)"],
          department: {
            name: "Technical Account Management",
            base_department: "Customer Success",
            department_tree: ["Customer Success", "Technical Account Management"],
          },
        },
      },
      src,
    );
    expect(mapped.workMode).toBeUndefined();
    expect(mapped.locations).toEqual([
      { text: "New York, NY", primary: true },
      { text: "Remote (United States)" },
    ]);
    expect(mapped.extras).toEqual({
      companyName: "Rippling",
      departmentTree: ["Customer Success", "Technical Account Management"],
      baseDepartment: "Customer Success",
      employmentTypeLabel: "SALARIED_FT",
      payRangeDetails: [
        { location: "US Tier 2", isRemote: false },
        { location: "US Tier 3", isRemote: false },
      ],
    });
  });

  it("fetches the posting endpoint for detail and treats a 404 as gone", async () => {
    const { ctx, urls } = fakeCtx(() => ({ uuid: "a" }));
    const detail = await rippling.detail?.(
      src,
      { id: "a b", listing: {} } satisfies RawPosting,
      ctx,
    );
    expect(detail).toEqual({ uuid: "a" });
    expect(urls).toEqual([
      "https://api.rippling.com/platform/api/ats/v1/board/rippling/jobs/a%20b",
    ]);
    const failing = (status: number): CollectContext => ({
      http: {
        getJson: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
        postJson: async () => {
          throw new Error("unexpected postJson");
        },
        getText: async () => {
          throw new Error("unexpected getText");
        },
      },
      maxPostings: 1_000_000,
      record: () => {},
    });
    const posting = { id: "x", listing: {} } satisfies RawPosting;
    await expect(rippling.detail?.(src, posting, failing(404))).rejects.toBeInstanceOf(PostingGone);
    await expect(rippling.detail?.(src, posting, failing(500))).rejects.toThrow("HTTP 500");
  });
});

describe("gem", () => {
  const src = source("gem", "helm-health");

  it("lists every posting in one request", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("gem-list"));
    const { items, result } = await drain(gem.list(src, ctx));
    expect(urls).toEqual(["https://api.gem.com/job_board/v0/helm-health/job_posts/"]);
    expect(items).toHaveLength(2);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("rejects a non-array answer", async () => {
    const { ctx } = fakeCtx(() => ({ message: "nope" }));
    await expect(drain(gem.list(src, ctx))).rejects.toThrow(SchemaError);
  });

  it("maps the posting", () => {
    const [row] = fixture("gem-list") as Json[];
    const job = gem.map({ id: "x", listing: row as Json }, src);
    expect(job.title).toBe("Chief of Staff");
    expect(job.url).toMatch(/^https:\/\/jobs\.gem\.com\/helm-health\//);
    expect(job.workMode).toBe("remote");
    expect(job.employmentType).toBe("full_time");
    expect(job.description.length).toBeGreaterThan(50);
    expect(job.locations[0]).toMatchObject({ text: "United States - Remote", primary: true });
    expect(job.postedAt).toBeDefined();
    expect(job.compensation).toEqual([]);
  });
});

describe("pinpoint", () => {
  const src = source("pinpoint", "superiorgroup");

  it("lists every posting in one request", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("pinpoint-list"));
    const { items, result } = await drain(pinpoint.list(src, ctx));
    expect(urls).toEqual(["https://superiorgroup.pinpointhq.com/postings.json"]);
    expect(items).toHaveLength(2);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("accepts an empty board but rejects other shapes", async () => {
    const empty = fakeCtx(() => ({ data: [] }));
    expect((await drain(pinpoint.list(src, empty.ctx))).items).toEqual([]);
    const bad = fakeCtx(() => ({ postings: [] }));
    await expect(drain(pinpoint.list(src, bad.ctx))).rejects.toThrow(SchemaError);
  });

  it("maps the ad sections, pay and workplace", () => {
    const [row] = (fixture("pinpoint-list") as { data: Json[] }).data;
    const job = pinpoint.map({ id: "565960", listing: row as Json }, src);
    expect(job.title).toBe("Construction Safety Coordinator (Central Ohio)");
    expect(job.url).toBe(
      "https://superiorgroup.pinpointhq.com/en/postings/fbb8e1d3-52a6-4de4-8b41-fdce671a1ec1",
    );
    expect(job.workMode).toBe("onsite");
    expect(job.department).toBe("Safety");
    expect(job.description).toContain("Key Responsibilities");
    expect(job.compensation).toEqual([
      {
        min: 32,
        max: 46,
        currency: "USD",
        interval: "hour",
        component: "base",
        text: "$32.00 - $46.00 / hour",
      },
    ]);
  });

  it("leaves pay out when the employer hides it", () => {
    const [row] = (fixture("pinpoint-list") as { data: Record<string, Json>[] }).data;
    const job = pinpoint.map({ id: "1", listing: { ...row, compensation_visible: false } }, src);
    expect(job.compensation).toEqual([]);
  });
});

describe("breezy", () => {
  const src = source("breezy", "urrly");
  const feed = fixture("breezy-list") as Json[];

  function ctxFor(page: string): CollectContext & { urls: string[] } {
    const urls: string[] = [];
    const unused = async () => {
      throw new Error("unused");
    };
    return {
      http: {
        getJson: async (url) => {
          urls.push(url);
          return { status: 200, url, data: feed };
        },
        postJson: unused,
        getText: async (url) => {
          urls.push(url);
          return { status: 200, url, data: page };
        },
      },
      maxPostings: 1_000_000,
      record: () => {},
      urls,
    };
  }

  it("lists the feed, descriptions included, in one request", async () => {
    const ctx = ctxFor("");
    const { items, result } = await drain(breezy.list(src, ctx));
    expect(ctx.urls).toEqual(["https://urrly.breezy.hr/json?verbose=true"]);
    expect(items.map((i) => i.id)).toEqual(["36028fb8ea4f", "52a8d92b1010"]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("takes the description from the feed and pay from the job page's JSON-LD", async () => {
    const ctx = ctxFor(text("breezy-detail.html"));
    const listing = feed[0] as Json;
    const detail = await breezy.detail?.(src, { id: "36028fb8ea4f", listing }, ctx);
    expect(ctx.urls).toEqual([
      "https://urrly.breezy.hr/p/36028fb8ea4f-ai-automation-engineer-remote-u-s",
    ]);
    const job = breezy.map({ id: "36028fb8ea4f", listing, detail }, src);
    expect(job.title).toBe("AI Automation Engineer (Remote - U.S.)");
    expect(job.description).toContain("AI-native builder");
    expect(job.workMode).toBe("remote");
    expect(job.employmentType).toBe("Full-Time");
    expect(job.locations[0]).toMatchObject({
      city: "Beverly Hills",
      countryCode: "US",
      remote: true,
    });
    expect(job.compensation[0]).toMatchObject({
      min: 120000,
      max: 150000,
      currency: "USD",
      interval: "year",
      component: "base",
    });
  });

  it("fetches no job page for a posting whose feed row states no salary", async () => {
    const ctx = ctxFor(text("breezy-detail.html"));
    const listing = { ...(feed[1] as object), salary: "" } as Json;
    const detail = await breezy.detail?.(src, { id: "52a8d92b1010", listing }, ctx);
    expect(ctx.urls).toEqual([]);
    const job = breezy.map({ id: "52a8d92b1010", listing, detail }, src);
    expect(job.description).toContain("virtual assistant");
    expect(job.compensation).toEqual([]);
  });

  it("maps a listing without detail, and a job page without JSON-LD adds nothing", async () => {
    const listing = feed[0] as Json;
    const bare = breezy.map({ id: "36028fb8ea4f", listing }, src);
    expect(bare.description).toContain("AI-native builder");
    expect(bare.compensation).toEqual([]);
    const detail = await breezy.detail?.(
      src,
      { id: "36028fb8ea4f", listing },
      ctxFor("<html></html>"),
    );
    expect(breezy.map({ id: "36028fb8ea4f", listing, detail }, src).compensation).toEqual([]);
  });

  it("maps structured street addresses, coordinates and postal codes from the feed", () => {
    const listing = {
      ...(feed[0] as Record<string, Json>),
      locations: [],
      location: {
        ...obj(obj(feed[0]).location),
        streetAddress: {
          location: "270 Lafayette St, New York, NY 10012, USA",
          lat: 40.7238449,
          lng: -73.9965201,
          components: [
            { long_name: "New York", short_name: "NY", types: ["administrative_area_level_1"] },
            { long_name: "10012", short_name: "10012", types: ["postal_code"] },
          ],
        },
      },
    };
    const job = breezy.map({ id: "36028fb8ea4f", listing }, src);
    expect(job.extras.locationDetails).toEqual([
      {
        location: "Beverly Hills, CA",
        regionCode: "CA",
        streetAddress: "270 Lafayette St, New York, NY 10012, USA",
        postalCode: "10012",
        latitude: 40.7238449,
        longitude: -73.9965201,
      },
    ]);
  });

  it("treats a posting page that no longer exists (404) as gone, and other failures as failures", async () => {
    const listing = feed[0] as Json;
    const failing = (status: number): CollectContext => ({
      http: {
        getJson: async () => {
          throw new Error("unexpected getJson");
        },
        postJson: async () => {
          throw new Error("unexpected postJson");
        },
        getText: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
      },
      maxPostings: 1_000_000,
      record: () => {},
    });
    const posting = { id: "36028fb8ea4f", listing };
    await expect(breezy.detail?.(src, posting, failing(404))).rejects.toBeInstanceOf(PostingGone);
    await expect(breezy.detail?.(src, posting, failing(500))).rejects.toThrow("HTTP 500");
  });
});
