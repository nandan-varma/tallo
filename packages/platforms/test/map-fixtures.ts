import { readFileSync } from "node:fs";
import type { Json, JsonObject, RawPosting, SourceConfig } from "@tallo/contracts";
import { arr, obj } from "@tallo/contracts";
import {
  fedex,
  google,
  icims,
  jobvite,
  meta,
  personio,
  phenom,
  successfactors,
  teamtailor,
} from "../src/index.ts";
import { drain, fakeCtx, fixture, source, textCtx, textFixture } from "./helpers.ts";

export interface FixtureCase {
  platform: string;
  source: SourceConfig;
  posting: RawPosting;
}

export async function fixtureCases(): Promise<FixtureCase[]> {
  const text = (name: string) => textFixture(name);
  const item = <T = Json>(name: string, ...path: (string | number)[]): T => {
    let value: Json = fixture(name);
    for (const key of path) value = typeof key === "number" ? arr(value)[key]! : obj(value)[key]!;
    return value as T;
  };
  const eightfoldCase = async (id: string, domain: string): Promise<FixtureCase> => {
    const detail = obj(fixture(`${id}-detail`)).data;
    const sitemapPath = new URL(`./fixtures/${id}-sitemap.xml`, import.meta.url);
    let postingId: string | undefined;
    try {
      const sitemap = readFileSync(sitemapPath, "utf8");
      postingId = /\/careers\/job\/(\d{1,20})/.exec(sitemap)?.[1];
    } catch {
      // Microsoft and Starbucks fixtures are detail/list rows rather than a sitemap recording.
    }
    const resolvedId = postingId ?? String(obj(detail).id ?? "1");
    return {
      platform: id,
      source: source(id, domain),
      posting: {
        id: resolvedId,
        listing: { id: resolvedId, lastmod: "2026-11-05T03:27:32Z" },
        detail,
      },
    };
  };

  const icimsSource = source("icims", "careers-patternenergy");
  const icimsList = await drain(
    icims.list(
      icimsSource,
      textCtx(text("icims-list.html").replace(/<link rel="next"[^>]*\/>/, "")).ctx,
    ),
  );
  const icimsPosting = icimsList.items[0]!;
  const icimsDetail = await icims.detail!(
    icimsSource,
    icimsPosting,
    textCtx(text("icims-job.html")).ctx,
  );

  const personioSource = source("personio", "personio");
  const personioCtx = textCtx(text("personio-list.xml")).ctx;
  const personioPosting = (await drain(personio.list(personioSource, personioCtx))).items[0]!;

  const teamtailorSource = source("teamtailor", "dustin");
  const teamtailorPosting = (
    await drain(teamtailor.list(teamtailorSource, textCtx(text("teamtailor-list.rss")).ctx))
  ).items[0]!;

  const jobviteSource = source("jobvite", "qXJ9Vfwu");
  const jobvitePosting = (
    await drain(jobvite.list(jobviteSource, textCtx(text("jobvite-feed.xml")).ctx))
  ).items[1]!;

  const googleSource = source("google", "careers");
  const googleCtx = fakeCtx(() => null).ctx;
  googleCtx.http.getText = async (url) => ({
    status: 200,
    url,
    data: url.includes("page=2") ? text("google-list-2.html") : text("google-list-1.html"),
  });
  const googlePosting = (await drain(google.list(googleSource, googleCtx))).items[0]!;

  const metaSource = source("meta", "meta");
  const metaPosting: RawPosting = {
    id: "2486789151677735",
    listing: item("meta-list", "data", "job_search_with_featured_jobs_v2", "all_jobs", 0),
  };
  const metaDetailCtx = fakeCtx(() => null).ctx;
  metaDetailCtx.http.getText = async (url) => ({
    status: 200,
    url,
    data: text("meta-detail.html"),
  });
  const metaDetail = await meta.detail!(metaSource, metaPosting, metaDetailCtx);

  const fedexSource = source("fedex", "careers.fedex.com");
  const fedexPosting: RawPosting = {
    id: "P25-394285-1",
    listing: { url: "https://careers.fedex.com/a/job/P25-394285-1" },
  };
  const fedexDetail = await fedex.detail!(
    fedexSource,
    fedexPosting,
    textCtx(text("fedex-us-page.html")).ctx,
  );

  const phenomSource = source("phenom", "www.jobs-ups.com");
  const phenomPosting: RawPosting = {
    id: "260d9feb-dfb0-4830-9da0-1346ba4e6f03",
    listing: item("phenom-list", "refineSearch", "data", "jobs", 0),
  };
  const phenomDetail = await phenom.detail!(
    phenomSource,
    phenomPosting,
    textCtx(text("phenom-driver-page.html")).ctx,
  );

  const successfactorsSource = source("successfactors", "careers.jetblue.com");
  const successfactorsPosting: RawPosting = {
    id: "1435275200",
    listing: { id: "1435275200", url: "https://careers.jetblue.com/job/x/1435275200/" },
  };
  const successfactorsDetail = await successfactors.detail!(
    successfactorsSource,
    successfactorsPosting,
    textCtx(text("successfactors-job.html")).ctx,
  );

  const radancySource = source("radancy", "www.att.jobs");
  const bestbuyJob = item<JsonObject>(
    "bestbuy-paid-page",
    "result",
    "containers",
    0,
    "rows",
    0,
    "columns",
    0,
    "widgets",
    0,
    "widget",
    "data",
    "job",
  );

  return [
    {
      platform: "amazon",
      source: source("amazon", "amazon"),
      posting: { id: "10610733", listing: item("amazon-list", "jobs", 0) },
    },
    {
      platform: "apple",
      source: source("apple", "careers"),
      posting: { id: "200696388-0836", listing: {}, detail: item("apple-detail", "res") },
    },
    {
      platform: "ashby",
      source: source("ashby", "ramp"),
      posting: { id: "x", listing: item("ashby-list", "jobs", 0) },
    },
    {
      platform: "bamboohr",
      source: source("bamboohr", "cardinal"),
      posting: { id: "48", listing: {}, detail: item("bamboohr-detail", "result") },
    },
    {
      platform: "bestbuy",
      source: source("bestbuy", "jobs.bestbuy.com"),
      posting: { id: "1056984BR", listing: null, detail: { job: bestbuyJob } },
    },
    {
      platform: "breezy",
      source: source("breezy", "urrly"),
      posting: { id: "36028fb8ea4f", listing: item("breezy-list", 0) },
    },
    await eightfoldCase("ericsson", "ericsson.com"),
    { platform: "fedex", source: fedexSource, posting: { ...fedexPosting, detail: fedexDetail } },
    {
      platform: "gem",
      source: source("gem", "helm-health"),
      posting: { id: "x", listing: item("gem-list", 0) },
    },
    {
      platform: "goldman",
      source: source("goldman", "goldmansachs"),
      posting: { id: "187295", listing: item("goldman-list", "data", "roleSearch", "items", 2) },
    },
    { platform: "google", source: googleSource, posting: googlePosting },
    {
      platform: "greenhouse",
      source: source("greenhouse", "anthropic"),
      posting: {
        id: "5456619008",
        listing: fixture("greenhouse-detail"),
        detail: fixture("greenhouse-detail"),
      },
    },
    {
      platform: "ibm",
      source: source("ibm", "ibm"),
      posting: { id: "145865", listing: item("ibm-list", "hits", "hits", 0) },
    },
    {
      platform: "icims",
      source: icimsSource,
      posting: { ...icimsPosting, detail: icimsDetail },
    },
    { platform: "jobvite", source: jobviteSource, posting: jobvitePosting },
    {
      platform: "lever",
      source: source("lever", "palantir"),
      posting: { id: "x", listing: item("lever-list", 0) },
    },
    { platform: "meta", source: metaSource, posting: { ...metaPosting, detail: metaDetail } },
    await eightfoldCase("microsoft", "microsoft.com"),
    await eightfoldCase("morganstanley", "morganstanley.com"),
    {
      platform: "netflix",
      source: source("netflix", "netflix.com"),
      posting: {
        id: "790298014263",
        listing: item("netflix-list", "positions", 0),
        detail: fixture("netflix-detail-onsite"),
      },
    },
    {
      platform: "oraclecloud",
      source: source("oraclecloud", "jpmc.fa.oraclecloud.com", { siteNumber: "CX_1001" }),
      posting: {
        id: "210574363",
        listing: item("oraclecloud-list", "items", 0, "requisitionList", 0),
        detail: item("oraclecloud-detail", "items", 0),
      },
    },
    {
      platform: "personio",
      source: personioSource,
      posting: personioPosting,
    },
    {
      platform: "phenom",
      source: phenomSource,
      posting: { ...phenomPosting, detail: phenomDetail },
    },
    {
      platform: "pinpoint",
      source: source("pinpoint", "superiorgroup"),
      posting: { id: "565960", listing: item("pinpoint-list", "data", 0) },
    },
    await eightfoldCase("qualcomm", "qualcomm.com"),
    {
      platform: "radancy",
      source: radancySource,
      posting: { id: "103623609872", listing: {}, detail: fixture("radancy-att-detail") },
    },
    {
      platform: "recruitee",
      source: source("recruitee", "deephealth"),
      posting: { id: "2824483", listing: item("recruitee-list", "offers", 0) },
    },
    {
      platform: "rippling",
      source: source("rippling", "rippling"),
      posting: {
        id: "bfd0490f-784b-4611-8721-c1eee7716ba7",
        listing: item("rippling-list", 1),
        detail: fixture("rippling-detail"),
      },
    },
    {
      platform: "smartrecruiters",
      source: source("smartrecruiters", "servicenow"),
      posting: {
        id: "744000157571919",
        listing: item("smartrecruiters-list", "content", 0),
        detail: fixture("smartrecruiters-detail"),
      },
    },
    await eightfoldCase("starbucks", "starbucks.com"),
    {
      platform: "successfactors",
      source: successfactorsSource,
      posting: { ...successfactorsPosting, detail: successfactorsDetail },
    },
    { platform: "teamtailor", source: teamtailorSource, posting: teamtailorPosting },
    {
      platform: "tiktok",
      source: source("tiktok", "tiktok"),
      posting: {
        id: "7721999557722736949",
        listing: item("tiktok-list", "data", "job_post_list", 0),
      },
    },
    {
      platform: "walmart",
      source: source("walmart", "walmart"),
      posting: { id: "R-2701127", listing: {}, detail: fixture("walmart-detail") },
    },
    {
      platform: "workable",
      source: source("workable", "huggingface"),
      posting: { id: "81B46579FE", listing: item("workable-list", "jobs", 0) },
    },
    {
      platform: "workday",
      source: source("workday", "accenture", { wd: "wd1" }),
      posting: {
        id: "/job/1",
        listing: item("workday-list", "jobPostings", 1),
        detail: fixture("workday-detail"),
      },
    },
  ];
}
