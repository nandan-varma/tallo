import { readFileSync } from "node:fs";
import { prepareJob } from "@tallo/catalog";
import type { CollectContext, Http, Json, RawPosting } from "@tallo/contracts";
import { jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { icims, SchemaError } from "../src/index.ts";
import { drain, fixture, source } from "./helpers.ts";

describe("icims", () => {
  const html = (name: string) =>
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const src = source("icims", "careers-patternenergy");
  const lastPage = () => html("icims-list.html").replace(/<link rel="next"[^>]*\/>/, "");
  const jibe = source("icims", "careers-githubinc", { jibeHost: "www.github.careers" });
  const text = (handler: (url: string) => string) => {
    const urls: string[] = [];
    const http: Http = {
      getJson: async () => {
        throw new Error("unexpected getJson");
      },
      postJson: async () => {
        throw new Error("unexpected postJson");
      },
      getText: async (url) => {
        urls.push(url);
        return { status: 200, url, data: handler(url) };
      },
    };
    return { urls, ctx: { http, maxPostings: 1_000_000, record: () => {} } as CollectContext };
  };

  it("pages the portal through rel=next and keeps every card field", async () => {
    const { ctx, urls } = text((url) =>
      url.includes("pr=0")
        ? html("icims-list.html")
        : html("icims-list.html")
            .replace(/<link rel="next"[^>]*\/>/, "")
            .replace(/3771/g, "13771")
            .replace(/3770/g, "13770"),
    );
    const { items, result } = await drain(icims.list(src, ctx));
    expect(urls).toEqual([
      "https://careers-patternenergy.icims.com/jobs/search?pr=0&in_iframe=1",
      "https://careers-patternenergy.icims.com/jobs/search?pr=1&in_iframe=1",
    ]);
    expect(items).toHaveLength(4);
    expect(items[0]?.id).toBe("3771");
    expect(items[0]?.listing).toMatchObject({
      title: "AP Accountant I",
      url: "https://careers-patternenergy.icims.com/jobs/3771/ap-accountant-i/job",
      fields: [{ label: "Job ID", value: "2026-3771" }],
    });
    expect(obj(items[0]?.listing).header).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Posted Date", title: "11/19/2026 4:56 PM" }),
      ]),
    );
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("fails loudly on shapes it does not know and treats a listings page without cards as empty", async () => {
    const empty = '<div class="iCIMS_MainWrapper iCIMS_ListingsPage">Sorry, no jobs</div>';
    const { items } = await drain(icims.list(src, text(() => empty).ctx));
    expect(items).toEqual([]);
    await expect(
      drain(icims.list(src, text(() => "<html>oops</html>").ctx)),
    ).rejects.toBeInstanceOf(SchemaError);
    const redirect =
      "<script>window.top.location.href = 'https:\\/\\/www.x.careers\\/jobs';</script>";
    await expect(drain(icims.list(src, text(() => redirect).ctx))).rejects.toThrow(/jibeHost/);
    const noLink = html("icims-list.html").replace(/href="[^"]*"( class="iCIMS_Anchor")/, "$1");
    await expect(drain(icims.list(src, text(() => noLink).ctx))).rejects.toBeInstanceOf(
      SchemaError,
    );
  });

  it("never claims a complete portal listing after its posting budget is exhausted", async () => {
    const { ctx } = text(lastPage);
    ctx.maxPostings = 1;
    await expect(drain(icims.list(src, ctx))).rejects.toThrow(/budget/i);
  });

  it("rejects repeated Jibe pages rather than counting duplicates toward completeness", async () => {
    const fx = fixture("icims-jibe-list") as { jobs: Json[]; totalCount: number };
    const ctx: CollectContext = {
      http: {
        getJson: async (url: string) => ({
          status: 200,
          url,
          data: { jobs: fx.jobs, totalCount: 4 },
        }),
      } as unknown as Http,
      maxPostings: 100,
      record: () => {},
    };
    await expect(drain(icims.list(jibe, ctx))).rejects.toThrow(/repeated/i);
  });

  it("keeps unknown original card markup and the entire detail response", async () => {
    const list = lastPage().replace(
      "AP Accountant I",
      '<custom-field data-extra="yes">Unknown source value</custom-field>AP Accountant I',
    );
    const { items } = await drain(icims.list(src, text(() => list).ctx));
    expect(obj(items[0]?.listing).rawHtml).toContain('data-extra="yes"');
    const detailBody = `${html("icims-job.html")}<custom-field data-unmapped="retained">Extra</custom-field>`;
    const detail = await icims.detail?.(src, items[0] as RawPosting, text(() => detailBody).ctx);
    expect(obj(detail).rawHtml).toBe(detailBody);
  });

  it("normalizes only the relative date in raw-HTML fingerprints", async () => {
    const list = lastPage();
    const first = (await drain(icims.list(src, text(() => list).ctx))).items[0]!;
    const relative = list.replace(/1 day ago/g, "2 days ago");
    const later = (await drain(icims.list(src, text(() => relative).ctx))).items[0]!;
    expect(icims.fingerprint?.(first.listing)).toEqual(icims.fingerprint?.(later.listing));
    const changed = list.replace(
      'class="iCIMS_JobCardItem"',
      'class="iCIMS_JobCardItem" data-source-extra="changed"',
    );
    const other = (await drain(icims.list(src, text(() => changed).ctx))).items[0]!;
    expect(icims.fingerprint?.(first.listing)).not.toEqual(icims.fingerprint?.(other.listing));
  });

  it("fingerprints without the relative posted date", () => {
    const base = {
      header: [{ label: "Posted Date", value: "1 day ago", title: "11/19/2026 4:56 PM" }],
    };
    const later = {
      header: [{ label: "Posted Date", value: "2 days ago", title: "11/19/2026 4:56 PM" }],
    };
    expect(icims.fingerprint?.(base)).toEqual(icims.fingerprint?.(later));
  });

  it.each<[string, string | undefined]>([
    ["United States", "US"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal unresolved template observed in source JSON-LD
    ["Hidden (${12781}", undefined],
  ])("keeps a non-code addressCountry as source text: %s", async (country, code) => {
    const job = icims.map(
      {
        id: "264564",
        listing: {
          title: "Support",
          url: "https://careers-libertymutual.icims.com/jobs/264564/support/job",
        },
        detail: {
          jsonLd: {
            description: "Support customers.",
            jobLocation: [{ address: { addressLocality: "Remote", addressCountry: country } }],
          },
        },
      },
      src,
    );
    const prepared = await prepareJob(job, src, "a".repeat(64));
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
    expect(job.locations[0]?.countryCode).toBe(code);
    expect(job.locations[0]?.country).toBe(country);
  });

  it("maps the portal card and the job page JSON-LD", async () => {
    const { ctx } = text(() => html("icims-job.html"));
    const { items } = await drain(icims.list(src, text(lastPage).ctx));
    const first = items[0] as RawPosting;
    const detail = await icims.detail?.(src, first, ctx);
    const job = icims.map({ ...first, detail }, src);
    expect(job).toMatchObject({
      postingId: "3771",
      title: "AP Accountant I",
      requisitionId: "2026-3771",
      postedAt: "2026-11-19T05:00:00.000Z",
      expiresAt: "2027-11-19T05:00:00.000Z",
    });
    // The JSON-LD address states PA, US; the card's placeholder text is only a fallback when no address is present.
    expect(job.locations[0]).toMatchObject({ text: "PA, US", region: "PA", countryCode: "US" });
    expect(job.locations[0]?.city).toBeUndefined();
    expect(job.employmentType).toBe("OTHER");
    expect(job.requisitionId).toBe("2026-3771");
    expect(job.description).toContain("Dynamic Energy Solutions");
    expect(job.compensation).toEqual([]);
    expect(job.extras).toMatchObject({
      occupationalCategory: "Accounting",
      hiringOrganization: "Pattern Energy Group LP",
    });
  });

  it("keeps a multi-place card's places and reads other tenants' field labels", async () => {
    const { items } = await drain(
      icims.list(src, text(() => html("icims-list-facility.html")).ctx),
    );
    const job = icims.map(items[0] as RawPosting, src);
    expect(job.employmentType).toBe("Full Time");
    expect(job.locations[0]?.text).toBe("US-IL-Chicago");
    expect(job.extras).toMatchObject({
      header: [{ label: "Facility", value: "Resurrection Medical Center" }],
    });
    expect(job.description).toBe("");
  });

  it("maps each JSON-LD address of a multi-place posting with its own structure", async () => {
    const { ctx } = text(() => html("icims-job.html"));
    const { items } = await drain(icims.list(src, text(lastPage).ctx));
    const first = items[0] as RawPosting;
    const detail = obj(await icims.detail?.(src, first, ctx));
    const address = (locality: string, region: string, country: string) => ({
      "@type": "Place",
      address: {
        "@type": "PostalAddress",
        addressLocality: locality,
        addressRegion: region,
        addressCountry: country,
      },
    });
    const job = icims.map(
      {
        ...first,
        detail: {
          ...detail,
          jsonLd: {
            ...obj(detail.jsonLd),
            jobLocation: [address("Austin", "TX", "US"), address("Toronto", "ON", "CA")],
          },
        },
      },
      src,
    );
    expect(job.locations.map((l) => [l.city, l.region, l.countryCode])).toEqual([
      ["Austin", "TX", "US"],
      ["Toronto", "ON", "CA"],
    ]);
    expect(job.locations[0]?.primary).toBe(true);
  });

  it("uses the job-level category as the department when the page states one", async () => {
    const { ctx } = text(() => html("icims-job-sections.html"));
    const { items } = await drain(icims.list(src, text(lastPage).ctx));
    const first = items[0] as RawPosting;
    const detail = await icims.detail?.(src, first, ctx);
    expect(icims.map({ ...first, detail }, src).department).toBe("Accounting");
  });

  it("falls back to occupationalCategory for the department when no Category field exists", async () => {
    // icims-job.html has a Category header; remove it so only the JSON-LD occupationalCategory remains.
    const page = html("icims-job.html").replace(
      /<div class="iCIMS_JobHeaderTag">\s*<dt class="iCIMS_JobHeaderField">Category<\/dt>[\s\S]*?<\/div>/,
      "",
    );
    expect(page).not.toContain("Category</dt>");
    const { ctx } = text(() => page);
    const { items } = await drain(icims.list(src, text(lastPage).ctx));
    const first = items[0] as RawPosting;
    const detail = await icims.detail?.(src, first, ctx);
    expect(obj(detail).fields).not.toContainEqual(expect.objectContaining({ label: "Category" }));
    const job = icims.map({ ...first, detail }, src);
    expect(job.department).toBe("Accounting");
  });

  it("falls back to the job page ad sections without JSON-LD", async () => {
    const { ctx } = text(() => html("icims-job-sections.html"));
    const { items } = await drain(icims.list(src, text(lastPage).ctx));
    const detail = await icims.detail?.(src, items[0] as RawPosting, ctx);
    const job = icims.map({ ...(items[0] as RawPosting), detail }, src);
    expect(job.description.length).toBeGreaterThan(100);
    await expect(
      icims.detail?.(src, items[0] as RawPosting, text(() => "<p>x</p>").ctx),
    ).rejects.toBeInstanceOf(SchemaError);
  });

  it("reads a Jibe-fronted tenant from /api/jobs and maps the row", async () => {
    const fx = fixture("icims-jibe-list") as { jobs: Json[]; totalCount: number };
    const urls: string[] = [];
    const http: Http = {
      getJson: async (url) => {
        urls.push(url);
        const page = Number(new URL(url).searchParams.get("page"));
        return {
          status: 200,
          url,
          data: {
            jobs:
              page === 1
                ? fx.jobs
                : [
                    {
                      ...obj(fx.jobs[0]),
                      data: { ...obj(obj(fx.jobs[0]).data), req_id: "new-page-id" },
                    },
                  ],
            totalCount: 3,
          },
        };
      },
      postJson: async () => {
        throw new Error("x");
      },
      getText: async () => {
        throw new Error("x");
      },
    };
    const ctx = { http, maxPostings: 1_000_000, record: () => {} } as CollectContext;
    const { items, result } = await drain(icims.list(jibe, ctx));
    expect(urls).toEqual([
      "https://www.github.careers/api/jobs?page=1&limit=100",
      "https://www.github.careers/api/jobs?page=2&limit=100",
    ]);
    expect(items).toHaveLength(3);
    expect(result.complete).toBe(true);
    const job = icims.map(items[0] as RawPosting, jibe);
    expect(job).toMatchObject({
      postingId: "7998",
      title: "Principal Product Manager, Fraud & Safety",
      applyUrl: "https://careers-githubinc.icims.com/jobs/7998/login",
      url: "https://www.github.careers/jobs/7998",
      requisitionId: "7998",
      employmentType: "FULL_TIME",
    });
    expect(job.locations[0]).toMatchObject({ countryCode: "US" });
    // salary_* are 0 with no currency or interval: unstated, so no pay line.
    expect(job.compensation).toEqual([]);
    expect(job.extras).toMatchObject({
      createdAt: "2026-11-20T22:37:43+0000",
      language: "en-us",
      locationType: "ANY",
      hiringOrganization: "GitHub, Inc.",
    });
    expect(job.extras).not.toHaveProperty("multipleLocations");
    expect(job.description).toContain("GitHub");
    // The row states no department and no expiry, so neither is invented.
    expect(job.expiresAt).toBeUndefined();
    expect(job.department).toBe("Product");
  });

  it("maps positive Jibe salary fields as a pay band with unknown interval and keeps extra flags", () => {
    const fx = fixture("icims-jibe-list") as { jobs: Json[] };
    const row = obj(fx.jobs[0]);
    const data = obj(row.data);
    const job = icims.map(
      {
        id: "7998",
        listing: {
          data: {
            ...data,
            salary_min_value: 90000,
            salary_max_value: 120000,
            multipleLocations: true,
          },
        },
      },
      jibe,
    );
    expect(job.compensation).toEqual([
      { min: 90000, max: 120000, interval: "unknown", component: "unknown" },
    ]);
    expect(job.extras).toMatchObject({ multipleLocations: true });
  });

  it("maps the Jibe expiry date and prefers a stated department over the category", () => {
    const row = obj(fixture("icims-jibe-list") as Json) as { jobs: Json[] };
    const data = obj(obj(row.jobs[0]).data);
    const job = icims.map(
      {
        id: "7998",
        listing: {
          data: {
            ...data,
            department: "Security",
            posting_expiry_date: "2027-01-31T00:00:00+0000",
          },
        },
      },
      jibe,
    );
    expect(job.department).toBe("Security");
    expect(job.expiresAt).toBe("2027-01-31T00:00:00+0000");
  });

  it("rejects a Jibe response that ends early or lacks totalCount", async () => {
    const mk = (data: Json): CollectContext =>
      ({
        http: {
          getJson: async (url: string) => ({ status: 200, url, data }),
        } as unknown as CollectContext["http"],
        maxPostings: 10,
        record: () => {},
      }) as CollectContext;
    await expect(drain(icims.list(jibe, mk({ jobs: [] })))).rejects.toBeInstanceOf(SchemaError);
    await expect(drain(icims.list(jibe, mk({ jobs: [], totalCount: 5 })))).rejects.toBeInstanceOf(
      SchemaError,
    );
  });

  it("validates the tenant key and only allows known Jibe hosts", () => {
    expect(() => icims.validate(source("icims", "../x"))).toThrow(/icims/);
    expect(() => icims.validate(source("icims", "evil.example.com"))).toThrow(/icims/);
    expect(() => icims.validate(jibe)).not.toThrow();
    expect(() =>
      icims.validate(source("icims", "careers-x", { jibeHost: "evil.example.com" })),
    ).toThrow(/jibeHost/);
  });
});
