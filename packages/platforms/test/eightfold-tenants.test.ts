import { prepareJob } from "@tallo/catalog";
import type { CollectContext, Http, Issue, Json } from "@tallo/contracts";
import { arr, jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { ericsson, morganstanley, platformFor, qualcomm, requestHosts } from "../src/index.ts";
import { PostingGone } from "../src/kit.ts";
import { drain, fixture, source } from "./helpers.ts";

const sha = "a".repeat(64);

describe.each([
  {
    platform: qualcomm,
    id: "qualcomm",
    domain: "qualcomm.com",
    host: "careers.qualcomm.com",
    name: "Qualcomm",
    sort: "&sort_by=relevance",
  },
  {
    platform: morganstanley,
    id: "morganstanley",
    domain: "morganstanley.com",
    host: "morganstanley.eightfold.ai",
    name: "Morgan Stanley",
    sort: "&sort_by=relevance",
  },
  {
    platform: ericsson,
    id: "ericsson",
    domain: "ericsson.com",
    host: "jobs.ericsson.com",
    name: "Ericsson",
    sort: "&sort_by=timestamp",
  },
] as const)("$id eightfold tenant", (site) => {
  const src = source(site.id, site.domain);
  const rowsOf = (): Json[] => arr(obj(obj(fixture(`${site.id}-list`)).data).positions);
  const rowOf = () => obj(rowsOf()[0]);
  const postingId = (): string => String(rowOf().id);
  const detailAnswer = fixture(`${site.id}-detail`);
  const detail = obj(detailAnswer).data as Json;

  const siteCtx = (handler: (start: number) => Json) => {
    const urls: string[] = [];
    const http: Http = {
      getText: async () => {
        throw new Error("unexpected getText");
      },
      getJson: async (url) => {
        urls.push(url);
        const start = Number(new URL(url).searchParams.get("start") ?? 0);
        return { status: 200, url, data: handler(start) };
      },
      postJson: async () => {
        throw new Error("unexpected postJson");
      },
    };
    const issues: Issue[] = [];
    return {
      ctx: { http, maxPostings: 1_000_000, record: (issue: Issue) => void issues.push(issue) },
      urls,
      issues,
    };
  };
  const answer = (count: number, rows: Json[]): Json => ({
    status: 200,
    data: { count, positions: rows },
  });
  const searchRow = (n: number): Json => ({
    id: 5000 + n,
    name: `Job ${n}`,
    postedTs: 1795000000 + n,
  });

  it("lists the search pages to the reported count and reads the count once per page", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => searchRow(i + 1));
    const { ctx, urls, issues } = siteCtx((start) => answer(12, rows.slice(start, start + 10)));
    const { items, result } = await drain(site.platform.list(src, ctx));
    expect(urls).toEqual([
      `https://${site.host}/api/pcsx/search?domain=${site.domain}&query=&location=&start=0${site.sort}`,
      `https://${site.host}/api/pcsx/search?domain=${site.domain}&query=&location=&start=10${site.sort}`,
    ]);
    expect(items.map((item) => item.id)).toEqual(rows.map((r) => String(obj(r).id)));
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(issues).toEqual([]);
  });

  it("is incomplete when the count changes or a page fails/refuses", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => searchRow(i + 1));
    const changed = siteCtx((start) =>
      start === 0 ? answer(12, rows.slice(0, 10)) : answer(13, rows.slice(10, 12)),
    );
    const r = await drain(site.platform.list(src, changed.ctx));
    expect(r.result.complete).toBe(false);
    expect(r.items).toHaveLength(10);
    expect(changed.issues[0]?.message).toMatch(/count changed from 12 to 13/);

    const failed = siteCtx(() => {
      throw Object.assign(new Error("refused"), { status: 429, retryAfterMs: 60_000 });
    });
    const f = await drain(site.platform.list(src, failed.ctx));
    expect(f.result.complete).toBe(false);
    expect(failed.issues[0]).toMatchObject({ code: "pagination", status: 429, retryable: true });
  });

  it("is incomplete when the pages end before the reported count", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => searchRow(i + 1));
    const short = siteCtx((start) => answer(12, start === 0 ? rows : []));
    const { result } = await drain(site.platform.list(src, short.ctx));
    expect(result.complete).toBe(false);
    expect(short.issues[0]?.message).toMatch(/ended at start 10 of 12/);
  });

  it("fingerprints the recorded search row stably on its allowlisted fields", () => {
    const row = rowOf();
    const stable = site.platform.fingerprint?.(row);
    expect(stable).toEqual(site.platform.fingerprint?.(structuredClone(row)));
    expect(stable).toEqual(
      site.platform.fingerprint?.({ ...row, stars: 99, solrScore: 12, isHot: 1, extra: "new" }),
    );
    expect(stable).not.toEqual(
      site.platform.fingerprint?.({ ...row, postedTs: Number(row.postedTs) + 1 }),
    );
    expect(obj(stable)).not.toHaveProperty("stars");
    expect(obj(stable)).not.toHaveProperty("solrScore");
    expect(obj(stable)).not.toHaveProperty("isHot");
    expect(obj(stable)).not.toHaveProperty("extra");
  });

  it("fetches one posting through position_details and treats 404 as gone", async () => {
    const urls: string[] = [];
    const ctx: CollectContext = {
      http: {
        getText: async () => {
          throw new Error("unexpected getText");
        },
        getJson: async (url) => {
          urls.push(url);
          return { status: 200, url, data: detailAnswer };
        },
        postJson: async () => {
          throw new Error("unexpected postJson");
        },
      },
      maxPostings: 10,
      record: () => {},
    };
    const id = postingId();
    const posting = { id, listing: { id } };
    const got = await site.platform.detail!(src, posting, ctx);
    expect(urls).toEqual([
      `https://${site.host}/api/pcsx/position_details?position_id=${id}&domain=${site.domain}&hl=en`,
    ]);
    expect(obj(got).name).toBeTruthy();
    const missing: CollectContext = {
      ...ctx,
      http: {
        ...ctx.http,
        getJson: async () => {
          throw Object.assign(new Error("404"), { status: 404 });
        },
      },
    };
    await expect(site.platform.detail!(src, posting, missing)).rejects.toBeInstanceOf(PostingGone);
  });

  it("maps the recorded detail", async () => {
    const id = postingId();
    const job = site.platform.map({ id, listing: rowOf(), detail }, src);
    expect(job.postingId).toBe(id);
    expect(job.title).toBe(obj(detail).name);
    expect(job.url).toBe(obj(detail).publicUrl);
    expect(job.description.length).toBeGreaterThan(100);
    expect(job.description).not.toMatch(/<[a-z]/i);
    expect(job.locations.length).toBeGreaterThan(0);
    expect(job.requisitionId).toBeTruthy();
    const prepared = await prepareJob(job, src, sha);
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
  });

  it("maps direct apply URLs and tenant-specific structured fields", () => {
    const job = site.platform.map({ id: postingId(), listing: rowOf(), detail }, src);
    const action = obj(obj(obj(detail).positionUserActions).applyAction);
    if (typeof action.applyUrl === "string") expect(job.applyUrl).toBe(action.applyUrl);
    else expect(job.applyUrl).toBe(job.url);
    if (site.id === "morganstanley") {
      expect(job.employmentType).toBe("Full time");
      expect(job.extras.jobLevel).toBe("Vice President");
    }
    if (site.id === "ericsson") {
      expect(job.extras.jobFunction).toBe("Service Delivery");
    }
  });

  it("validates the key, hosts and request host", () => {
    expect(() => platformFor(source(site.id, "evil.example"))).toThrow(new RegExp(site.name));
    expect(() => platformFor(src)).not.toThrow();
    expect(site.platform.hosts).toEqual([site.host]);
    expect(requestHosts(src)).toEqual([site.host]);
  });
});
