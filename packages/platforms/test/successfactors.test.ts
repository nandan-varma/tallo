import { prepareJob } from "@tallo/catalog";
import { jobFactsSchema } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { PostingGone, platformFor, SchemaError, successfactors } from "../src/index.ts";
import { drain, source, textCtx, textFixture } from "./helpers.ts";

const src = source("successfactors", "careers.jetblue.com");
const sha = "a".repeat(64);
const sitemap = (...ids: string[]) =>
  `<urlset>${ids
    .map(
      (id) =>
        `<url><loc>https://careers.jetblue.com/job/Boston-Analyst-%28A%29-MA-02128/${id}/</loc><lastmod>2026-11-21</lastmod></url>`,
    )
    .join("")}</urlset>`;

describe("successfactors", () => {
  it("is registered and accepts only reviewed sites", () => {
    expect(platformFor(src).id).toBe("successfactors");
    expect(() => platformFor(source("successfactors", "example.com"))).toThrow(/Unknown/);
  });

  it("lists each posting once from the sitemap, with its url", async () => {
    const { ctx, urls } = textCtx(sitemap("1435275200", "1453825400", "1435275200"));
    const { items, result } = await drain(successfactors.list(src, ctx));
    expect(urls).toEqual(["https://careers.jetblue.com/sitemap.xml"]);
    expect(items.map((i) => i.id)).toEqual(["1435275200", "1453825400"]);
    expect(items[0]?.listing).toEqual({
      id: "1435275200",
      url: "https://careers.jetblue.com/job/Boston-Analyst-%28A%29-MA-02128/1435275200/",
    });
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
  });

  it("reads an RSS feed's job links and skips other hosts", async () => {
    const xml =
      "<rss><channel><item><link>https://careers.jetblue.com/Tenant/job/A-B/111111/</link></item>" +
      "<item><link>https://elsewhere.example/job/A-B/222222/</link></item></channel></rss>";
    const { items } = await drain(successfactors.list(src, textCtx(xml).ctx));
    expect(items.map((i) => i.id)).toEqual(["111111"]);
  });

  it("refuses a sitemap that is not a urlset or feed", async () => {
    await expect(drain(successfactors.list(src, textCtx("<html></html>").ctx))).rejects.toThrow(
      /neither/,
    );
  });

  it("reads the posting's microdata and maps it", async () => {
    const posting = {
      id: "1435275200",
      listing: { id: "1435275200", url: "https://careers.jetblue.com/job/x/1435275200/" },
    };
    const { ctx } = textCtx(textFixture("successfactors-job.html"));
    const detail = await successfactors.detail?.(src, posting, ctx);
    const job = successfactors.map({ ...posting, detail }, src);
    expect(job.title).toBe("Senior Analyst FP&A (Commercial)");
    expect(job.department).toBe("Finance");
    expect(job.postedAt).toBe("2026-10-29T07:00:00.000Z");
    expect(job.applyUrl).toBe(
      "https://careers.jetblue.com/talentcommunity/apply/1435275200/?locale=en_US",
    );
    expect(job.locations[0]).toMatchObject({
      city: "Long Island City",
      region: "NY",
      country: "US",
    });
    expect(job.description).toContain("Position Summary");
    expect(jobFactsSchema.safeParse((await prepareJob(job, src, sha)).facts).success).toBe(true);
  });

  it("maps multiple locations, validThrough and industry from live microdata", async () => {
    const html = `<!DOCTYPE html><html><body>
      <div itemscope itemtype="http://schema.org/JobPosting">
        <span itemprop="title">Engineer</span>
        <span itemprop="jobLocation" itemscope itemtype="http://schema.org/Place">
          <span itemprop="address" itemscope itemtype="http://schema.org/PostalAddress">
            <meta itemprop="addressLocality" content="Orlando"><meta itemprop="addressRegion" content="FL">
            <meta itemprop="postalCode" content="32827"><meta itemprop="addressCountry" content="US">
          </span>
          <span itemprop="address" itemscope itemtype="http://schema.org/PostalAddress">
            <meta itemprop="addressLocality" content="Salt Lake City"><meta itemprop="addressRegion" content="UT">
            <meta itemprop="postalCode" content="84121"><meta itemprop="addressCountry" content="US">
          </span>
        </span>
        <meta itemprop="datePosted" content="Mon Dec 14 00:00:00 UTC 2026">
        <meta itemprop="validThrough" content="Sun Jan 10 05:00:00 UTC 2027">
        <meta itemprop="hiringOrganization" content="JetBlue Airways Corporation">
        <span itemprop="industry">Engineering, Technology</span>
        <div itemprop="description"><p>Job description text long enough.</p></div>
      </div></body></html>`;
    const posting = { id: "1", listing: { id: "1", url: "https://careers.jetblue.com/job/x/1/" } };
    const detail = await successfactors.detail?.(src, posting, textCtx(html).ctx);
    const job = successfactors.map({ ...posting, detail }, src);
    expect(job.locations.map((l) => l.text)).toEqual(["Orlando, FL, US", "Salt Lake City, UT, US"]);
    expect(job.postedAt).toBe("2026-12-14T00:00:00.000Z");
    expect(job.expiresAt).toBe("2027-01-10T05:00:00.000Z");
    expect(job.extras).toMatchObject({
      industry: "Engineering, Technology",
      locationDetails: [
        { location: "Orlando, FL, US", postalCode: "32827" },
        { location: "Salt Lake City, UT, US", postalCode: "84121" },
      ],
    });
  });

  it("turns a 404 or 410 into a gone posting", async () => {
    const posting = { id: "1", listing: { url: "https://careers.jetblue.com/job/x/1/" } };
    for (const status of [404, 410]) {
      const { ctx } = textCtx("");
      ctx.http.getText = async () => {
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      };
      await expect(successfactors.detail?.(src, posting, ctx)).rejects.toBeInstanceOf(PostingGone);
    }
  });

  it("fails on a page without the posting markup instead of closing the posting", async () => {
    const posting = { id: "1", listing: { url: "https://careers.jetblue.com/job/x/1/" } };
    const { ctx } = textCtx("<html><body>not found</body></html>");
    await expect(successfactors.detail?.(src, posting, ctx)).rejects.toThrow(SchemaError);
  });

  it("lists and maps SAP's RSS sitemap and Career Site Builder job page", async () => {
    const sap = source("successfactors", "careers.sap.com");
    expect(platformFor(sap).id).toBe("successfactors");
    const { items, result } = await drain(
      successfactors.list(sap, textCtx(textFixture("successfactors-sap-sitemap.xml")).ctx),
    );
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: false });
    expect(items.map((posting) => posting.id)).toEqual(["1455835233", "1452354533"]);
    expect(items[0]?.listing).toEqual({
      id: "1455835233",
      url: "https://careers.sap.com/job/Tokyo-Account-Executive-Corporate-Strategic-Toky-100-0004/1455835233/",
    });
    const posting = {
      id: "1451503133",
      listing: {
        id: "1451503133",
        url: "https://careers.sap.com/job/Tokyo-High-tech-Business-Process-Senior-Consultant-Japan-Toky-100-0004/1451503133/",
      },
    };
    const { ctx, urls } = textCtx(textFixture("successfactors-sap-job.html"));
    const detail = await successfactors.detail?.(sap, posting, ctx);
    expect(urls).toEqual([posting.listing.url]);
    const job = successfactors.map({ ...posting, detail }, sap);
    expect(job).toMatchObject({
      postingId: posting.id,
      title: "High-tech Business Process Senior Consultant - Japan",
      url: posting.listing.url,
      department: "Consulting and Professional Services",
      postedAt: "2026-12-24T02:00:00.000Z",
      applyUrl: "https://careers.sap.com/talentcommunity/apply/1451503133/?locale=en_US",
    });
    expect(job.locations[0]).toMatchObject({
      city: "Tokyo",
      region: "Toky",
      country: "JP",
    });
    expect(job.description).toContain("We help the world run better");
    expect(job.extras).toMatchObject({
      organization: "SAP",
      properties: {
        facility: "459927",
        location: "Tokyo, Tokyo, JP, 100-0004",
        shifttype: "Regular Full Time",
      },
    });
    expect(jobFactsSchema.safeParse((await prepareJob(job, sap, sha)).facts).success).toBe(true);
    const streetPosting = {
      id: "1452354533",
      listing: {
        id: "1452354533",
        url: "https://careers.sap.com/job/Bangalore-Cyber-Security-Design-Sr-Specialist-560066/1452354533/",
      },
    };
    const streetDetail = await successfactors.detail?.(
      sap,
      streetPosting,
      textCtx(textFixture("successfactors-sap-street-job.html")).ctx,
    );
    const streetJob = successfactors.map({ ...streetPosting, detail: streetDetail }, sap);
    expect(streetJob.locations[0]?.text).toBe("Bangalore, IN, 560066");
    expect(streetJob.locations[0]?.city).toBeUndefined();
    expect(streetJob.extras).toMatchObject({
      properties: { location: "Bangalore, IN, 560066" },
    });
  });

  it("only accepts the stated date format, leaving other text untyped", async () => {
    const { ctx } = textCtx(
      textFixture("successfactors-job.html").replace(
        "Thu Oct 29 07:00:00 UTC 2026",
        "Thu Oct 29 07:00:00 PST 2026",
      ),
    );
    const posting = {
      id: "1435275200",
      listing: { url: "https://careers.jetblue.com/job/x/1435275200/" },
    };
    const detail = await successfactors.detail?.(src, posting, ctx);
    const job = successfactors.map({ ...posting, detail }, src);
    expect(job.postedAt).toBeUndefined();
    expect(job.extras.datePosted).toBe("Thu Oct 29 07:00:00 PST 2026");
  });
});
