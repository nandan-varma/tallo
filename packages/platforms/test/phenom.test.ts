import { prepareJob } from "@tallo/catalog";
import type { Json } from "@tallo/contracts";
import { jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { phenom, platformFor, SchemaError } from "../src/index.ts";
import { drain, fakeCtx, fixture, source, textCtx, textFixture } from "./helpers.ts";

const src = source("phenom", "www.jobs-ups.com");
const sha = "a".repeat(64);
const rows = (obj(obj(fixture("phenom-list")).refineSearch).data as { jobs: Json[] }).jobs;

/** A widget answering `total` rows of the recorded shape, honouring `from` and `size`. */
function widget(total: number) {
  return fakeCtx((_url, body) => {
    const { from, size } = obj(body) as { from: number; size: number };
    const jobs = Array.from({ length: Math.max(0, Math.min(size, total - from)) }, (_, i) => ({
      ...obj(rows[0]),
      jobId: `job-${from + i}`,
    }));
    return { refineSearch: { status: 200, hits: jobs.length, totalHits: total, data: { jobs } } };
  });
}

describe("phenom", () => {
  it("is registered and validates its key and locale params", () => {
    expect(platformFor(src).id).toBe("phenom");
    expect(() => platformFor(source("phenom", "example.com"))).toThrow(/jobs-ups/);
    expect(() => platformFor(source("phenom", "www.jobs-ups.com", { path: "../x" }))).toThrow(
      /path/,
    );
    expect(() => platformFor(source("phenom", "www.jobs-ups.com", { lang: "EN" }))).toThrow(/lang/);
  });

  it("pages the widget by 500 until totalHits and is complete", async () => {
    const { ctx, urls } = widget(1200);
    const { items, result } = await drain(phenom.list(src, ctx));
    expect(items).toHaveLength(1200);
    expect(urls).toEqual(Array(3).fill("https://www.jobs-ups.com/widgets"));
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("reads the next sort order when ties reorder rows across a page edge, until it holds every hit", async () => {
    const sorts: string[] = [];
    const { ctx, issues } = fakeCtx((_url, body) => {
      const { from, sortBy } = obj(body) as { from: number; sortBy: string };
      sorts.push(sortBy);
      // The default order repeats row 499 at 500 and so never shows row 500; the next order is whole.
      const index = (i: number) => (sortBy === "" && from + i === 500 ? 499 : from + i);
      const jobs = Array.from({ length: Math.max(0, Math.min(500, 700 - from)) }, (_, i) => ({
        ...obj(rows[0]),
        jobId: `job-${index(i)}`,
      }));
      return { refineSearch: { status: 200, hits: jobs.length, totalHits: 700, data: { jobs } } };
    });
    const { items, result } = await drain(phenom.list(src, ctx));
    expect(new Set(items.map((i) => i.id)).size).toBe(700);
    expect(sorts).toEqual(["", "", "Most recent", "Most recent"]);
    expect(result.complete).toBe(true);
    expect(issues).toEqual([]);
  });

  it("sends the search page's own request and keeps each row untouched", async () => {
    const bodies: Json[] = [];
    const { ctx } = fakeCtx((_url, body) => {
      bodies.push(body ?? null);
      return fixture("phenom-list");
    });
    const { items } = await drain(phenom.list(src, ctx));
    expect(bodies[0]).toMatchObject({
      ddoKey: "refineSearch",
      pageName: "search-results",
      lang: "en_us",
      country: "us",
      from: 0,
      size: 500,
      sortBy: "",
    });
    expect(items.map((i) => i.id)).toEqual(["260d9feb-dfb0-4830-9da0-1346ba4e6f03", "R26042684"]);
    expect(items[0]?.listing).toEqual(rows[0]);
  });

  it("is incomplete when the count changes between sort orders, whatever the union holds", async () => {
    const { ctx, issues } = fakeCtx((_url, body) => {
      const { from, sortBy } = obj(body) as { from: number; sortBy: string };
      // 700 hits with row 500 lost at the edge, then the board shrinks to 650.
      const total = sortBy === "" ? 700 : 650;
      const index = (i: number) => (sortBy === "" && from + i === 500 ? 499 : from + i);
      const jobs = Array.from({ length: Math.max(0, Math.min(500, total - from)) }, (_, i) => ({
        ...obj(rows[0]),
        jobId: `job-${index(i)}`,
      }));
      return { refineSearch: { status: 200, hits: jobs.length, totalHits: total, data: { jobs } } };
    });
    const { result } = await drain(phenom.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toMatch(/700\/650 hits/);
  });

  it("advances by the rows a page returned, so a short page skips nothing", async () => {
    const froms: number[] = [];
    const { ctx } = fakeCtx((_url, body) => {
      const { from } = obj(body) as { from: number };
      froms.push(from);
      // The widget answers at most 400 rows a request on this board.
      const jobs = Array.from({ length: Math.max(0, Math.min(400, 1000 - from)) }, (_, i) => ({
        ...obj(rows[0]),
        jobId: `job-${from + i}`,
      }));
      return { refineSearch: { status: 200, hits: jobs.length, totalHits: 1000, data: { jobs } } };
    });
    const { items, result } = await drain(phenom.list(src, ctx));
    expect(froms).toEqual([0, 400, 800]);
    expect(items).toHaveLength(1000);
    expect(result.complete).toBe(true);
  });

  it("tries every sort order up to the offset cap, then reports a non-retryable truncation", async () => {
    const sorts = new Set<string>();
    const { ctx, issues } = fakeCtx((_url, body) => {
      const { from, sortBy } = obj(body) as { from: number; sortBy: string };
      sorts.add(sortBy);
      const jobs = Array.from({ length: 500 }, (_, i) => ({
        ...obj(rows[0]),
        jobId: `job-${from + i}`,
      }));
      return { refineSearch: { status: 200, hits: 500, totalHits: 12_000, data: { jobs } } };
    });
    const { items, result } = await drain(phenom.list(src, ctx));
    expect(items).toHaveLength(10_000);
    expect([...sorts]).toEqual(["", "Most recent", "Most relevant"]);
    expect(result.complete).toBe(false);
    expect(issues.at(-1)).toMatchObject({ code: "pagination", retryable: false });
  });

  it("is incomplete when the budget stops it or the board is cut short", async () => {
    const budget = widget(250);
    budget.ctx.maxPostings = 5;
    const stopped = await drain(phenom.list(src, budget.ctx));
    expect(stopped.items).toHaveLength(5);
    expect(stopped.result.complete).toBe(false);
    expect(budget.issues[0]?.code).toBe("budget");

    // Claims 300 hits but the second page is empty: the listing is not the whole board.
    const short = fakeCtx((_url, body) => {
      const jobs = obj(body).from === 0 ? rows : [];
      return { refineSearch: { status: 200, hits: jobs.length, totalHits: 300, data: { jobs } } };
    });
    expect((await drain(phenom.list(src, short.ctx))).result.complete).toBe(false);
    expect(short.issues.at(-1)).toMatchObject({ code: "pagination", message: /2 of 300 hits/ });
  });

  it("throws on an unexpected shape instead of returning an empty listing", async () => {
    await expect(drain(phenom.list(src, fakeCtx(() => ({ nope: 1 })).ctx))).rejects.toThrow(
      SchemaError,
    );
  });

  it("detail keeps only the public JSON-LD and reads the id's job page", async () => {
    const { ctx, urls } = textCtx(textFixture("phenom-corp-page.html"));
    const detail = await phenom.detail?.(src, { id: "R26042684", listing: rows[1] ?? null }, ctx);
    expect(urls).toEqual(["https://www.jobs-ups.com/us/en/job/R26042684"]);
    expect(Object.keys(obj(detail))).toEqual(["jsonLd"]);
    await expect(
      phenom.detail?.(src, { id: "x", listing: null }, textCtx("<html/>").ctx),
    ).rejects.toThrow(SchemaError);
  });

  it("falls back to only the public description when the JobPosting script is empty", async () => {
    const posting = { id: "WHQ00027031", listing: rows[0] ?? null };
    const detail = await phenom.detail?.(
      src,
      posting,
      textCtx(textFixture("phenom-empty-ld-page.html")).ctx,
    );
    expect(detail).toEqual({
      description: '<p>Build &amp; ship the platform</p><p>Say "hi" to the team.</p>',
    });
    const job = phenom.map({ ...posting, detail }, src);
    expect(job.description).toContain("Build & ship the platform");
    expect(job.description).toContain('Say "hi" to the team.');
    expect(job.description).not.toMatch(/private@example|recruiterAssistant/);
  });

  it("turns a 410 page into a gone posting", async () => {
    const { ctx } = textCtx("");
    ctx.http.getText = async () => {
      throw Object.assign(new Error("410"), { status: 410 });
    };
    await expect(phenom.detail?.(src, { id: "R1", listing: null }, ctx)).rejects.toThrow(/gone/);
  });

  it("maps the hourly seasonal driver", async () => {
    const posting = { id: "260d9feb-dfb0-4830-9da0-1346ba4e6f03", listing: rows[0] ?? null };
    const detail = await phenom.detail?.(
      src,
      posting,
      textCtx(textFixture("phenom-driver-page.html")).ctx,
    );
    const job = phenom.map({ ...posting, detail }, src);
    expect(job).toMatchObject({
      postingId: posting.id,
      title: "Seasonal Support Driver",
      department: "Operations",
      employmentType: "PART_TIME",
      requisitionId: posting.id,
      postedAt: "2026-11-19T01:04:59.000+0000",
      compensation: [],
      extras: {
        openingPayRate: "$23.00/hour",
        contractType: "Temporary",
        schedule: "Part time",
        workHours: "24 hours per week",
      },
    });
    expect(job.url).toBe(`https://www.jobs-ups.com/us/en/job/${posting.id}`);
    expect(job.applyUrl).toContain("fountain.com/apply/ups");
    expect(job.locations[0]).toMatchObject({
      primary: true,
      city: "Seattle",
      region: "Washington",
    });
    expect(job.description).toMatch(/Seasonal Support Driver/);
    expect(job.description).not.toMatch(/&lt;|<p/);
    expect(jobFactsSchema.safeParse((await prepareJob(job, src, sha)).facts).success).toBe(true);
  });

  it("maps a corporate role with several places and no pay", async () => {
    const posting = { id: "R26042684", listing: rows[1] ?? null };
    const detail = await phenom.detail?.(
      src,
      posting,
      textCtx(textFixture("phenom-corp-page.html")).ctx,
    );
    const job = phenom.map({ ...posting, detail }, src);
    expect(job).toMatchObject({
      title: "Director, Software Engineering (Flex Location)",
      department: "Information Technology",
      employmentType: "FULL_TIME",
      requisitionId: "R26042684",
    });
    expect(job.applyUrl).toContain("myworkdayjobs.com");
    expect(job.locations).toHaveLength(3);
    expect(job.locations[1]?.city).toBeUndefined();
    expect(job.extras).not.toHaveProperty("openingPayRate");
  });

  it("maps structured JSON-LD baseSalary and jobLocationType when present", () => {
    const job = phenom.map(
      {
        id: "x",
        listing: { ...obj(rows[0]), title: "Paid role" },
        detail: {
          jsonLd: {
            "@type": "JobPosting",
            title: "Paid role",
            description: "&lt;p&gt;Work&lt;/p&gt;",
            employmentType: ["FULL_TIME"],
            jobLocationType: "TELECOMMUTE",
            applicantLocationRequirements: { "@type": "Country", name: "US" },
            baseSalary: {
              "@type": "MonetaryAmount",
              currency: "USD",
              value: {
                "@type": "QuantitativeValue",
                minValue: 100000,
                maxValue: 120000,
                unitText: "YEAR",
              },
            },
          },
        },
      },
      src,
    );
    expect(job.workMode).toBe("remote");
    expect(job.compensation).toEqual([
      { min: 100000, max: 120000, currency: "USD", interval: "year", component: "base" },
    ]);
    expect(job.extras).toMatchObject({
      jobLocationType: "TELECOMMUTE",
      applicantLocationRequirements: ["US"],
    });
  });

  it("takes the first posted date candidate that passes the strict ISO parser", () => {
    const listing = obj(rows[0]);
    const postedAt = (postedDate: string | undefined, datePosted: string | undefined) =>
      phenom.map(
        {
          id: "x",
          listing: { ...listing, postedDate: postedDate ?? null },
          detail: { jsonLd: { "@type": "JobPosting", datePosted: datePosted ?? null } },
        },
        src,
      ).postedAt;
    expect(postedAt("not a date", "2026-11-21")).toBe("2026-11-21");
    expect(postedAt("2026-02-30", "2026-11-21")).toBe("2026-11-21");
    expect(postedAt("2026-02-30", "2026-13-01")).toBeUndefined();
  });

  it("fingerprints without the machine-derived fields", () => {
    const row = obj(rows[0]);
    const print = obj(phenom.fingerprint?.(row ?? null));
    expect(print).not.toHaveProperty("ml_skills");
    expect(print).not.toHaveProperty("ml_job_parser");
    expect(print.title).toBe("Seasonal Support Driver");
  });
});
