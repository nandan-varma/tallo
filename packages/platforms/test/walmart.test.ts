import type { JsonObject } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { platformFor, walmart } from "../src/index.ts";
import { drain, fixture, source, textCtx } from "./helpers.ts";

const src = source("walmart", "walmart");
const sitemap = `<urlset><url><loc>https://careers.walmart.com/us/en/home</loc></url>
<url><loc>https://careers.walmart.com/us/en/jobs/R-1</loc></url>
<url><loc>https://careers.walmart.com/us/en/jobs/R-2</loc></url>
<url><loc>https://careers.walmart.com/us/en/jobs/R-2</loc></url></urlset>`;

describe("walmart", () => {
  it("calls the page's job-not-found route a gone posting, not a broken one", async () => {
    const page = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { pagePath: "/content/careers/us/en/job-not-found" } },
      query: { country: "us", lang: "en", page: ["job-not-found"] },
    })}</script></html>`;
    const { ctx } = textCtx(page);
    const posting = { id: "R-404", listing: { id: "R-404", url: "x" } };
    await expect(walmart.detail!(src, posting, ctx)).rejects.toThrow(/is gone \(job-not-found\)/);
    const stringQuery = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ query: { page: "job-not-found" } })}</script></html>`;
    await expect(walmart.detail!(src, posting, textCtx(stringQuery).ctx)).rejects.toThrow(
      /is gone \(job-not-found\)/,
    );
    const htmlOnly = textCtx("<html><body>/us/en/job-not-found</body></html>").ctx;
    await expect(walmart.detail!(src, posting, htmlOnly)).rejects.toThrow(
      /page without __NEXT_DATA__/,
    );
  });

  it("is registered and validates its key", () => {
    expect(platformFor(src).id).toBe("walmart");
    expect(() => walmart.validate(source("walmart", "other"))).toThrow();
  });

  it("lists posting ids from the sitemap once each", async () => {
    const { ctx, urls } = textCtx(sitemap);
    const { items, result } = await drain(walmart.list(src, ctx));
    expect(items.map((i) => i.id)).toEqual(["R-1", "R-2"]);
    expect(urls).toHaveLength(1);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("rejects an unexpected sitemap", async () => {
    await expect(drain(walmart.list(src, textCtx("<html/>").ctx))).rejects.toThrow();
  });

  it("detail reads the embedded page data and fails on a missing job page", async () => {
    const page = `<script id=__NEXT_DATA__ type="application/json">${JSON.stringify({ props: { pageProps: fixture("walmart-detail") } })}</script>`;
    const got = await walmart.detail?.(src, { id: "R-2701127", listing: {} }, textCtx(page).ctx);
    expect(got).toHaveProperty("jobDetails.jobId", "R-2701127");
    await expect(
      walmart.detail?.(src, { id: "R-9", listing: {} }, textCtx("<html/>").ctx),
    ).rejects.toThrow();
  });

  it("maps the posting", () => {
    const job = walmart.map(
      { id: "R-2701127", listing: {}, detail: fixture("walmart-detail") },
      src,
    );
    expect(job.title).toContain("Group Director");
    expect(job.url).toBe("https://careers.walmart.com/us/en/jobs/R-2701127");
    expect(job.compensation[0]).toMatchObject({ min: 254000, max: 481000, interval: "year" });
    expect(job.locations[0]?.city).toBe("SAN BRUNO");
    expect(job.department).toBeUndefined();
    expect(job.extras.profileMapping).toBeDefined();
    expect(job.extras).toHaveProperty("recruitingStartDate");
    expect(job.extras).toHaveProperty("createdAt");
    expect(job.extras.shifts).toEqual([
      { id: "WeekdayDay", value: "Weekday Day" },
      { id: "WeekendDay", value: "Weekend Day" },
    ]);
  });

  it("maps organization, cost center, shifts and location details", () => {
    const job = walmart.map(
      { id: "R-1075582", listing: {}, detail: fixture("walmart-detail-org") },
      src,
    );
    expect(job.compensation[0]).toMatchObject({
      min: 20.6,
      max: 24.1,
      currency: "USD",
      region: "DAYTON, Texas",
      interval: "hour",
      component: "base",
    });
    expect(job.extras).toMatchObject({
      payPlanAmount: 21.2,
      compensationPlan: "Hourly_Plan",
      organization: {
        companyName: "Sam's East, Inc.",
        costCenterName: "US06698 06698 SAM'S DC DAYTON TX",
      },
      locationDetails: [
        {
          storeNumber: "6698",
          name: "SAM'S DC DAYTON TX",
          storeType: "Wholesale - Warehouse/DC",
        },
      ],
    });
    expect(job.locations[0]?.text).toBe("451 FM 686, DAYTON, TX, 77535-6378, US");
    expect(job.extras).not.toHaveProperty("employmentTypeCode");
    expect(job.extras).not.toHaveProperty("payFrequency");
  });

  it("moves every qualification item into the description and cuts extras", () => {
    const raw = JSON.parse(JSON.stringify(fixture("walmart-detail"))) as {
      jobDetails: JsonObject;
    };
    const longQualified = walmart.map(
      { id: "R-2701127", listing: {}, detail: fixture("walmart-detail") },
      src,
    );
    const minimum = raw.jobDetails.minimumQualification as string[];
    const preferred = raw.jobDetails.preferredQualification as string[];
    expect(longQualified.description).toContain("Minimum qualifications");
    expect(longQualified.description).toContain("Preferred qualifications");
    const norm = (text: string) => text.replace(/\s+/g, " ").trim();
    for (const item of [...minimum, ...preferred])
      expect(norm(longQualified.description)).toContain(norm(item));
    expect(longQualified.extras).not.toHaveProperty("minimumQualification");
    expect(longQualified.extras).not.toHaveProperty("preferredQualification");
    expect(new TextEncoder().encode(JSON.stringify(longQualified.extras)).byteLength).toBeLessThan(
      1000,
    );

    const detail = { jobDetails: { ...raw.jobDetails } };
    const longMinimum = "m".repeat(600);
    const longPreferred = "p".repeat(600);
    detail.jobDetails.minimumQualification = [longMinimum, "short minimum"];
    detail.jobDetails.preferredQualification = [longPreferred, "short preferred"];
    const job = walmart.map({ id: "R-2701127", listing: {}, detail }, src);
    expect(job.description).toContain(longMinimum);
    expect(job.description).toContain("short minimum");
    expect(job.description).toContain(longPreferred);
    expect(job.description).toContain("short preferred");
    expect(job.extras).not.toHaveProperty("minimumQualification");
    expect(job.extras).not.toHaveProperty("preferredQualification");
    expect(new TextEncoder().encode(JSON.stringify(job.extras)).byteLength).toBeLessThan(4096);
  });
});
