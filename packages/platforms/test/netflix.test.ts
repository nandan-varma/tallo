import { prepareJob } from "@tallo/catalog";
import type { CollectContext, Http, Issue, Json } from "@tallo/contracts";
import { jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { netflix, PostingGone, platformFor } from "../src/index.ts";
import { drain, fakeCtx, fixture, source } from "./helpers.ts";

const src = source("netflix", "netflix.com");
const list = obj(fixture("netflix-list"));
const rows = list.positions as Json[];

const host = "explore.jobs.netflix.net";
const sitemapUrl = `https://${host}/careers/sitemap.xml?domain=netflix.com`;
const searchUrl = `https://${host}/api/apply/v2/jobs?domain=netflix.com&start=0&num=10`;
const pageUrl = (n: number) =>
  `https://${host}/careers/job/${n}-job?domain=netflix.com&amp;microsite=netflix.com`;
const sitemap = (ns: number[]) =>
  `<?xml version='1.0' encoding='UTF-8'?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://${host}/careers?domain=netflix.com</loc></url>
${ns.map((n) => `  <url><loc>${pageUrl(n)}</loc><lastmod>2026-12-01T10:00:00Z</lastmod></url>`).join("\n")}
</urlset>`;

const page = (count: number, ids: number[]) => ({
  count,
  positions: ids.map((n) => ({ id: n, name: `Job ${n}` })),
});
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/** A site answering the sitemap with `sitemap` and the newest search page with `search`; either may throw. */
function siteCtx(search: () => Json, sitemap: () => string) {
  const urls: string[] = [];
  const issues: Issue[] = [];
  const http: Http = {
    getText: async (url) => {
      urls.push(url);
      return { status: 200, url, data: sitemap() };
    },
    getJson: async (url) => {
      urls.push(url);
      return { status: 200, url, data: search() };
    },
    postJson: async () => {
      throw new Error("unexpected postJson");
    },
  };
  return {
    ctx: { http, maxPostings: 1_000_000, record: (issue: Issue) => void issues.push(issue) },
    urls,
    issues,
  };
}

describe("netflix", () => {
  it("lists the sitemap and newest search page, complete when they match the count", async () => {
    const { ctx, urls, issues } = siteCtx(
      () => fixture("netflix-list"),
      () => sitemap([790298014263, 790319610169]),
    );
    const { items, result } = await drain(netflix.list(src, ctx));
    expect(urls).toEqual([sitemapUrl, searchUrl]);
    expect(items.map((item) => item.id)).toEqual(["790298014263", "790319610169"]);
    expect(items[0]?.listing).toEqual({
      ...obj(rows[0]),
      id: "790298014263",
      url: pageUrl(790298014263).replace("&amp;", "&"),
      lastmod: "2026-12-01T10:00:00Z",
    });
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
    expect(issues).toEqual([]);
  });

  it("is complete when the first page holds the whole board and the sitemap names extra closed postings", async () => {
    const { ctx, issues } = siteCtx(
      () => page(3, [1, 2, 3]),
      () => sitemap([1, 2, 3, 4]),
    );
    const { items, result } = await drain(netflix.list(src, ctx));
    expect(items).toHaveLength(4);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
    expect(issues).toEqual([]);
  });

  it("is incomplete when the newest search page does not hold the whole board, even with sitemap overlap", async () => {
    const { ctx, issues } = siteCtx(
      () => page(12, range(1, 11)),
      () => sitemap([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
    );
    const { items, result } = await drain(netflix.list(src, ctx));
    expect(items).toHaveLength(13);
    expect(result).toEqual({ complete: false, emptyIsAuthoritative: false });
    expect(issues.at(-1)?.message).toMatch(/holds 10 of 12 postings; its order is not by creation/);
  });

  it("accepts a real empty board, which the API distinguishes from an unknown domain by 404", async () => {
    const { ctx } = siteCtx(
      () => ({ count: 0, positions: [] }),
      () => sitemap([]),
    );
    const { items, result } = await drain(netflix.list(src, ctx));
    expect(items).toEqual([]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("is incomplete when the search reports zero postings but the sitemap still names some", async () => {
    const { ctx, issues } = siteCtx(
      () => page(0, []),
      () => sitemap([1]),
    );
    const { result } = await drain(netflix.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toMatch(
      /still lists 1 postings of a board whose search reports 0/,
    );
  });

  it("is incomplete when the distinct ids fall short of the count", async () => {
    const { ctx, issues } = siteCtx(
      () => page(25, range(1, 11)),
      () => sitemap([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    );
    const { result } = await drain(netflix.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toMatch(/holds 10 of 25 postings/);
  });

  it("stays incomplete when the first page is smaller than the board even if the sitemap covers the count", async () => {
    const { ctx, issues } = siteCtx(
      () => page(4, [4]),
      () => sitemap([1, 2, 3]),
    );
    const { result } = await drain(netflix.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues.at(-1)?.message).toMatch(/holds 1 of 4 postings/);
  });

  it("is complete without overlap when the page holds the whole board", async () => {
    const { ctx } = siteCtx(
      () => page(2, [2, 1]),
      () => sitemap([]),
    );
    const { result } = await drain(netflix.list(src, ctx));
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("lists the sitemap, incomplete, when the newest search page fails or is malformed", async () => {
    const refused = siteCtx(
      () => {
        throw Object.assign(new Error("refused"), { status: 429, retryAfterMs: 60_000 });
      },
      () => sitemap([1, 2]),
    );
    const f = await drain(netflix.list(src, refused.ctx));
    expect(f.items.map((item) => item.id)).toEqual(["1", "2"]);
    expect(f.result.complete).toBe(false);
    expect(refused.issues[0]).toMatchObject({ code: "pagination", status: 429, retryable: true });

    const bad: Json[] = [
      {},
      { count: 1 },
      { count: 1, positions: {} },
      { positions: [] },
      { count: -1, positions: [] },
      { count: 1.5, positions: [] },
      { count: 11, positions: range(1, 12).map((n) => ({ id: n })) },
      { count: 1, positions: [{ name: "no id" }] },
      { count: 1, positions: [{ id: "1/path" }] },
    ];
    for (const body of bad) {
      const malformed = siteCtx(
        () => body,
        () => sitemap([1]),
      );
      const m = await drain(netflix.list(src, malformed.ctx));
      expect(m.result.complete).toBe(false);
      expect(malformed.issues[0]?.code).toBe("pagination");
    }
  });

  it("reports rows past the reported count as incomplete", async () => {
    for (const body of [
      { count: 0, positions: [{ id: 1 }] },
      { count: 5, positions: range(1, 7).map((n) => ({ id: n })) },
    ]) {
      const { ctx, issues } = siteCtx(
        () => body,
        () => sitemap([]),
      );
      const { result } = await drain(netflix.list(src, ctx));
      expect(result.complete).toBe(false);
      expect(issues.at(-1)?.code).toBe("pagination");
    }
  });

  it("fails the listing when the sitemap cannot be read or is not a urlset", async () => {
    const html = siteCtx(
      () => page(1, [1]),
      () => "<html>maintenance</html>",
    );
    await expect(drain(netflix.list(src, html.ctx))).rejects.toThrow(/sitemap is not a urlset/);
    const down = siteCtx(
      () => page(1, [1]),
      () => {
        throw new Error("503");
      },
    );
    await expect(drain(netflix.list(src, down.ctx))).rejects.toThrow("503");
  });

  it("stops at the posting budget, incomplete", async () => {
    const { ctx, issues } = siteCtx(
      () => page(3, [1, 2, 3]),
      () => sitemap([1, 2, 3]),
    );
    const { items, result } = await drain(netflix.list(src, { ...ctx, maxPostings: 2 }));
    expect(items).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(issues[0]).toMatchObject({ code: "budget" });
  });

  it("fingerprints a posting by its sitemap lastmod alone", () => {
    const listing = { ...obj(rows[0]), id: "1", url: pageUrl(1), lastmod: "2026-12-01T10:00:00Z" };
    const stable = netflix.fingerprint?.(listing);
    expect(stable).toEqual({ id: "1", lastmod: "2026-12-01T10:00:00Z" });
    expect(netflix.fingerprint?.({ id: "1", lastmod: "2026-12-01T10:00:00Z" })).toEqual(stable);
    expect(netflix.fingerprint?.({ ...listing, lastmod: "2026-12-02T10:00:00Z" })).not.toEqual(
      stable,
    );
    expect(netflix.fingerprint?.({ ...obj(rows[0]), id: "1" })).toEqual({
      id: "1",
      lastmod: null,
    });
  });

  it("fetches the description from the public job endpoint", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("netflix-detail-onsite"));
    const detail = await netflix.detail!(src, { id: "790298014263", listing: rows[0]! }, ctx);
    expect(urls).toEqual([
      "https://explore.jobs.netflix.net/api/apply/v2/jobs/790298014263?domain=netflix.com",
    ]);
    expect(obj(detail).job_description).toContain("At Netflix, our mission");
  });

  it("treats a posting the API no longer has (404) as gone, and other failures as failures", async () => {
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
      maxPostings: 1000,
      record() {},
    });
    const posting = { id: "999999999999", listing: rows[0]! };
    await expect(netflix.detail?.(src, posting, failing(404))).rejects.toBeInstanceOf(PostingGone);
    await expect(netflix.detail?.(src, posting, failing(500))).rejects.toThrow("HTTP 500");
  });

  it("maps the onsite job and states only structured facts", async () => {
    const job = netflix.map(
      { id: "790298014263", listing: rows[0]!, detail: fixture("netflix-detail-onsite") },
      src,
    );
    expect(job).toMatchObject({
      postingId: "790298014263",
      title: "AI Engineer 6 - AI Foundation & Tooling, Ads Platform",
      url: "https://explore.jobs.netflix.net/careers/job/790298014263?microsite=netflix.com",
      applyUrl: "https://explore.jobs.netflix.net/careers/job/790298014263?microsite=netflix.com",
      workMode: "onsite",
      department: "Data & Insights",
      requisitionId: "AJRT30201",
      postedAt: "2026-10-19T00:00:00.000Z",
      compensation: [],
      experience: [],
    });
    expect(job.description).toContain("At Netflix, our mission");
    expect(job.locations[0]).toMatchObject({
      text: "Los Gatos,California,United States of America",
      primary: true,
    });
    expect(job.extras).toMatchObject({
      businessUnit: "Streaming",
      sourceType: "ATS",
      customFields: { job_req_id: ["AJRT30201"], team: ["Data & Insights"] },
    });
    const prepared = await prepareJob(job, src, "a".repeat(64));
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
  });

  it("copies only the known custom data fields, not unknown additions", () => {
    const detail = structuredClone(obj(fixture("netflix-detail-onsite")));
    const fields = obj(obj(detail.custom_JD).data_fields);
    fields.requisition_type = ["Regular"];
    fields.something_new = ["ignore me"];
    const job = netflix.map({ id: "790298014263", listing: rows[0]!, detail }, src);
    expect(job.extras.customFields).toEqual({
      job_req_id: ["AJRT30201"],
      posting_date: ["10-19-2026"],
      requisition_type: ["Regular"],
      team: ["Data & Insights"],
      work_type: ["Onsite"],
    });
  });

  it("maps a remote role from the listing's remote_local value and the detail's Work Type", async () => {
    const job = netflix.map(
      { id: "790319610169", listing: rows[1]!, detail: fixture("netflix-detail-remote") },
      src,
    );
    expect(job.title).toBe("Software Engineer 5, AI Observability");
    expect(job.workMode).toBe("remote");
    expect(job.department).toBe("Data & Insights");
    expect(job.postedAt).toBe("2026-11-19T00:00:00.000Z");
    expect(job.locations[0]?.text).toBe("Remote, United States");
    expect(job.description).toContain("Netflix");
    const prepared = await prepareJob(job, src, "b".repeat(64));
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
  });

  it("maps a listing without detail, leaving the description unknown", async () => {
    const job = netflix.map({ id: "790319610169", listing: rows[1]! }, src);
    expect(job.description).toBe("");
    expect(job.workMode).toBe("remote");
    expect(job.postedAt).toBe("2026-11-19T00:00:00.000Z");
    expect(job.applyUrl).toBe("https://explore.jobs.netflix.net/careers/job/790319610169");
    const prepared = await prepareJob(job, src, "c".repeat(64));
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
  });

  it("falls back to t_create when the structured posting date is missing or invalid", () => {
    const detail = obj(fixture("netflix-detail-onsite"));
    const custom = obj(detail.custom_JD);
    obj(custom.data_fields).posting_date = [];
    expect(netflix.map({ id: "790298014263", listing: rows[0]!, detail }, src).postedAt).toBe(
      "2024-07-23T00:00:00.000Z",
    );
    obj(custom.data_fields).posting_date = ["not-a-date"];
    expect(netflix.map({ id: "790298014263", listing: rows[0]!, detail }, src).postedAt).toBe(
      "2024-07-23T00:00:00.000Z",
    );
  });

  it("keeps the original listing fields untouched", async () => {
    const { ctx } = siteCtx(
      () => fixture("netflix-list"),
      () => sitemap([790298014263, 790319610169]),
    );
    const { items } = await drain(netflix.list(src, ctx));
    expect(items[0]?.listing).toMatchObject({
      ...obj(rows[0]),
      id: "790298014263",
      url: pageUrl(790298014263).replace("&amp;", "&"),
      lastmod: "2026-12-01T10:00:00Z",
    });
    expect(obj(items[1]?.listing).business_unit).toBe("Streaming");
  });

  it("rejects a source key that is not Netflix's public domain", () => {
    expect(() => platformFor(source("netflix", "netflix.com.evil"))).toThrow(/Netflix source key/);
    expect(() => platformFor(source("netflix", "../netflix.com"))).toThrow(/Invalid/);
  });
});
