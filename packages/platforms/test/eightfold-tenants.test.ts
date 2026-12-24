import { prepareJob } from "@tallo/catalog";
import type { CollectContext, Http, Issue, Json } from "@tallo/contracts";
import { jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import {
  ericsson,
  morganstanley,
  platformFor,
  qualcomm,
  requestHosts,
  SchemaError,
} from "../src/index.ts";
import { PostingGone } from "../src/kit.ts";
import { drain, fixture, source, textFixture } from "./helpers.ts";

const sha = "a".repeat(64);
const firstId = (xml: string): string => /\/careers\/job\/(\d{1,20})/.exec(xml)?.[1] ?? "";

describe.each([
  {
    platform: qualcomm,
    id: "qualcomm",
    domain: "qualcomm.com",
    host: "careers.qualcomm.com",
    name: "Qualcomm",
    sort: "",
  },
  {
    platform: morganstanley,
    id: "morganstanley",
    domain: "morganstanley.com",
    host: "morganstanley.eightfold.ai",
    name: "Morgan Stanley",
    sort: "&sort_by=timestamp",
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
  const sitemap = textFixture(`${site.id}-sitemap.xml`);
  const detailAnswer = fixture(`${site.id}-detail`);
  const detail = obj(detailAnswer).data as Json;

  const siteCtx = (body: string, search: () => Json) => {
    const urls: string[] = [];
    const http: Http = {
      getText: async (url) => {
        urls.push(url);
        return { status: 200, url, data: body };
      },
      getJson: async (url) => {
        urls.push(url);
        return { status: 200, url, data: search() };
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
  const total = (count: number): Json => ({ status: 200, data: { count, positions: [] } });

  it("lists the recorded sitemap postings and reads the reported total once", async () => {
    const { ctx, urls } = siteCtx(sitemap, () => total(2));
    const { items, result } = await drain(site.platform.list(src, ctx));
    expect(urls).toEqual([
      `https://${site.host}/careers/sitemap.xml?domain=${site.domain}`,
      `https://${site.host}/api/pcsx/search?domain=${site.domain}&query=&location=&start=0${site.sort}`,
    ]);
    expect(items.map((item) => item.id)).toEqual([
      firstId(sitemap),
      [...sitemap.matchAll(/\/careers\/job\/(\d{1,20})/g)][1]?.[1],
    ]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("is incomplete when the sitemap and the reported total disagree", async () => {
    const { ctx, issues } = siteCtx(sitemap, () => total(50));
    const { result } = await drain(site.platform.list(src, ctx));
    expect(result.complete).toBe(false);
    expect(issues[0]?.code).toBe("pagination");
  });

  it("throws on a sitemap that is not a urlset", async () => {
    const { ctx } = siteCtx("Please try again later", () => total(2));
    await expect(drain(site.platform.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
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
    const postingId = firstId(sitemap);
    const posting = { id: postingId, listing: { id: postingId } };
    const got = await site.platform.detail!(src, posting, ctx);
    expect(urls).toEqual([
      `https://${site.host}/api/pcsx/position_details?position_id=${postingId}&domain=${site.domain}&hl=en`,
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
    const postingId = firstId(sitemap);
    const job = site.platform.map(
      { id: postingId, listing: { id: postingId, lastmod: "2026-11-05T03:27:32Z" }, detail },
      src,
    );
    expect(job.postingId).toBe(postingId);
    expect(job.title).toBe(obj(detail).name);
    expect(job.url).toBe(obj(detail).publicUrl);
    expect(job.description.length).toBeGreaterThan(100);
    expect(job.description).not.toMatch(/<[a-z]/i);
    expect(job.locations.length).toBeGreaterThan(0);
    expect(job.requisitionId).toBeTruthy();
    const prepared = await prepareJob(job, src, sha);
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
  });

  it("validates the key, hosts and request host", () => {
    expect(() => platformFor(source(site.id, "evil.example"))).toThrow(new RegExp(site.name));
    expect(() => platformFor(src)).not.toThrow();
    expect(site.platform.hosts).toEqual([site.host]);
    expect(requestHosts(src)).toEqual([site.host]);
  });
});
