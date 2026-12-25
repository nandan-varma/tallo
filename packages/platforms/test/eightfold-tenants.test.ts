import { prepareJob } from "@tallo/catalog";
import type { CollectContext, Http, Issue, Json } from "@tallo/contracts";
import { arr, jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import {
  ericsson,
  microsoft,
  morganstanley,
  platformFor,
  qualcomm,
  requestHosts,
  starbucks,
} from "../src/index.ts";
import { PostingGone } from "../src/kit.ts";
import { drain, fixture, source, textFixture } from "./helpers.ts";

const sha = "a".repeat(64);

describe.each([
  {
    platform: microsoft,
    id: "microsoft",
    domain: "microsoft.com",
    host: "apply.careers.microsoft.com",
    name: "Microsoft",
  },
  {
    platform: starbucks,
    id: "starbucks",
    domain: "starbucks.com",
    host: "apply.starbucks.com",
    name: "Starbucks",
  },
  {
    platform: qualcomm,
    id: "qualcomm",
    domain: "qualcomm.com",
    host: "careers.qualcomm.com",
    name: "Qualcomm",
  },
  {
    platform: morganstanley,
    id: "morganstanley",
    domain: "morganstanley.com",
    host: "morganstanley.eightfold.ai",
    name: "Morgan Stanley",
  },
  {
    platform: ericsson,
    id: "ericsson",
    domain: "ericsson.com",
    host: "jobs.ericsson.com",
    name: "Ericsson",
  },
] as const)("$id eightfold tenant", (site) => {
  const src = source(site.id, site.domain);
  const rowsOf = (): Json[] => arr(obj(obj(fixture(`${site.id}-list`)).data).positions);
  const rowOf = () => obj(rowsOf()[0]);
  const postingId = (): string => String(rowOf().id);
  const detailAnswer = fixture(`${site.id}-detail`);
  const detail = obj(detailAnswer).data as Json;

  const searchUrl = `https://${site.host}/api/pcsx/search?domain=${site.domain}&query=&location=&start=0&sort_by=timestamp`;
  const sitemapUrl = `https://${site.host}/careers/sitemap.xml?domain=${site.domain}`;
  /** A site answering the newest search page with `search` and the sitemap with `sitemap`; either may throw. */
  const siteCtx = (search: () => Json, sitemap: () => string) => {
    const urls: string[] = [];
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
  const page = (n: number) =>
    `https://${site.host}/careers/job/${5000 + n}-job-${n}?domain=${site.domain}`;
  const sitemap = (ns: number[], extra = "") =>
    `<?xml version='1.0' encoding='UTF-8'?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://${site.host}/careers?domain=${site.domain}</loc><priority>1.0</priority></url>
${ns.map((n) => `  <url><loc>${page(n).replace("&", "&amp;")}</loc><lastmod>2026-12-0${n % 9}T10:00:00Z</lastmod></url>`).join("\n")}
${extra}</urlset>`;

  it("lists the sitemap, then the newest search page, complete when they match the count", async () => {
    // Postings 1-12 are open: the sitemap names 1-11, and 12 is too new for it.
    const { ctx, urls, issues } = siteCtx(
      () => answer(12, [searchRow(12), searchRow(11)]),
      () => sitemap([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    );
    const { items, result } = await drain(site.platform.list(src, ctx));
    expect(urls).toEqual([sitemapUrl, searchUrl]);
    expect(items.map((item) => item.id)).toEqual(
      [12, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => String(5000 + n)),
    );
    // A posting on the page keeps its search row; the sitemap adds its page link and last change.
    expect(items[1]?.listing).toEqual({
      ...obj(searchRow(11)),
      id: "5011",
      url: page(11),
      lastmod: "2026-12-02T10:00:00Z",
    });
    expect(items[0]?.listing).toEqual({ ...obj(searchRow(12)), id: "5012" });
    expect(items[2]?.listing).toEqual({
      id: "5001",
      url: page(1),
      lastmod: "2026-12-01T10:00:00Z",
    });
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(issues).toEqual([]);
  });

  it("reads the recorded sitemap: posting pages on its own host only, each once", () => {
    const xml = textFixture("qualcomm-sitemap.xml").replaceAll("careers.qualcomm.com", site.host);
    const offHost = `<url><loc>https://evil.example/careers/job/1-x</loc></url>`;
    const twice = xml.replace(
      "</urlset>",
      `${xml.match(/<url>[\s\S]*?<\/url>/)?.[0]}${offHost}</urlset>`,
    );
    const { ctx } = siteCtx(
      () => answer(2, [{ id: 446721975767, name: "Job" }]),
      () => twice,
    );
    return drain(site.platform.list(src, ctx)).then(({ items, result }) => {
      expect(items.map((item) => item.id).sort()).toEqual(["446721974850", "446721975767"]);
      expect(result.complete).toBe(true);
    });
  });

  it("is incomplete when the sitemap names extra closed postings, even when the page overlaps", async () => {
    const superset = siteCtx(
      () => answer(2, [searchRow(1)]),
      () => sitemap([1, 2, 3]),
    );
    const r = await drain(site.platform.list(src, superset.ctx));
    expect(r.items).toHaveLength(3);
    expect(r.result.complete).toBe(false);
    expect(superset.issues[0]?.message).toMatch(/list 3 distinct postings of 2/);
  });

  it("is incomplete when the distinct ids fall short of the count, and still lists them", async () => {
    const short = siteCtx(
      () => answer(5, [searchRow(3)]),
      () => sitemap([1, 2]),
    );
    const r = await drain(site.platform.list(src, short.ctx));
    expect(r.items).toHaveLength(3);
    expect(r.result.complete).toBe(false);
    expect(short.issues[0]?.message).toMatch(/list 3 distinct postings of 5/);
  });

  it("is incomplete when the search reports zero postings but the sitemap still names some", async () => {
    const cleared = siteCtx(
      () => answer(0, []),
      () => sitemap([1]),
    );
    const r = await drain(site.platform.list(src, cleared.ctx));
    expect(r.result.complete).toBe(false);
    expect(cleared.issues[0]?.message).toMatch(/list 1 distinct postings of 0/);
  });

  it("is incomplete when the count matches but the page shares no posting with the sitemap", async () => {
    // Postings 1-4 are open. The stale sitemap still names closed 9 and misses 3 and 4; the page has only 4.
    const lagging = siteCtx(
      () => answer(4, [searchRow(4)]),
      () => sitemap([1, 2, 9]),
    );
    const r = await drain(site.platform.list(src, lagging.ctx));
    expect(r.items.map((item) => item.id)).toEqual(["5004", "5001", "5002", "5009"]);
    expect(r.result.complete).toBe(false);
    expect(lagging.issues[0]?.message).toMatch(/names none of the newest search page's 1 postings/);
  });

  it("is complete without overlap when the page holds the whole board", async () => {
    const small = siteCtx(
      () => answer(2, [searchRow(2), searchRow(1)]),
      () => sitemap([]),
    );
    const r = await drain(site.platform.list(src, small.ctx));
    expect(r.result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("lists the sitemap, incomplete, when the newest search page fails or is malformed", async () => {
    const refused = siteCtx(
      () => {
        throw Object.assign(new Error("refused"), { status: 429, retryAfterMs: 60_000 });
      },
      () => sitemap([1, 2]),
    );
    const f = await drain(site.platform.list(src, refused.ctx));
    expect(f.items.map((item) => item.id)).toEqual(["5001", "5002"]);
    expect(f.result.complete).toBe(false);
    expect(refused.issues[0]).toMatchObject({ code: "pagination", status: 429, retryable: true });

    const malformedAnswers: Json[] = [
      { status: 200, data: { positions: [] } },
      { status: 200, data: { count: 1, positions: [{ name: "no id" }] } },
      { status: 500, data: {} },
    ];
    for (const bad of malformedAnswers) {
      const malformed = siteCtx(
        () => bad,
        () => sitemap([1]),
      );
      const m = await drain(site.platform.list(src, malformed.ctx));
      expect(m.items.map((item) => item.id)).toEqual(["5001"]);
      expect(m.result.complete).toBe(false);
      expect(malformed.issues[0]?.code).toBe("pagination");
    }
  });

  it("fails the listing when the sitemap cannot be read or is not a urlset", async () => {
    const html = siteCtx(
      () => answer(1, []),
      () => "<html>maintenance</html>",
    );
    await expect(drain(site.platform.list(src, html.ctx))).rejects.toThrow(
      /sitemap is not a urlset/,
    );
    const down = siteCtx(
      () => answer(1, []),
      () => {
        throw new Error("503");
      },
    );
    await expect(drain(site.platform.list(src, down.ctx))).rejects.toThrow("503");
  });

  it("stops at the posting budget, incomplete", async () => {
    const { ctx, issues } = siteCtx(
      () => answer(3, []),
      () => sitemap([1, 2, 3]),
    );
    const { items, result } = await drain(site.platform.list(src, { ...ctx, maxPostings: 2 }));
    expect(items).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(issues[0]).toMatchObject({ code: "budget" });
  });

  it("fingerprints a posting by its sitemap lastmod alone", () => {
    const listing = { ...obj(rowOf()), id: "1", url: page(1), lastmod: "2026-12-01T10:00:00Z" };
    const stable = site.platform.fingerprint?.(listing);
    expect(stable).toEqual({ id: "1", lastmod: "2026-12-01T10:00:00Z" });
    expect(site.platform.fingerprint?.({ id: "1", lastmod: "2026-12-01T10:00:00Z" })).toEqual(
      stable,
    );
    expect(
      site.platform.fingerprint?.({ ...listing, lastmod: "2026-12-02T10:00:00Z" }),
    ).not.toEqual(stable);
    expect(site.platform.fingerprint?.({ ...obj(rowOf()), id: "1" })).toEqual({
      id: "1",
      lastmod: null,
    });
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

  it("takes each place's country code from the matching standardized location, only in its exact shape", () => {
    const places = (locations: string[], standardizedLocations: string[]) =>
      site.platform
        .map(
          {
            id: postingId(),
            listing: rowOf(),
            detail: { ...obj(detail), locations, standardizedLocations },
          },
          src,
        )
        .locations.map((l) => [l.text, l.countryCode]);
    expect(places(["Australia, NSW, Sydney", "Australia"], ["Sydney, NSW, AU", "AU"])).toEqual([
      ["Australia, NSW, Sydney", "AU"],
      ["Australia", "AU"],
    ]);
    // Lists of different lengths cannot be paired; an unassigned code or another shape states nothing.
    expect(places(["Sydney", "Perth"], ["Sydney, NSW, AU"])).toEqual([
      ["Sydney", undefined],
      ["Perth", undefined],
    ]);
    expect(places(["Nowhere", "Sydney"], ["Nowhere, XX, ZZ", "Sydney, AU"])).toEqual([
      ["Nowhere", undefined],
      ["Sydney", undefined],
    ]);
  });

  it("validates the key, hosts and request host", () => {
    expect(() => platformFor(source(site.id, "evil.example"))).toThrow(new RegExp(site.name));
    expect(() => platformFor(src)).not.toThrow();
    expect(site.platform.hosts).toEqual([site.host]);
    expect(requestHosts(src)).toEqual([site.host]);
  });
});
