import type { CollectContext, Json, RawPosting, SourceConfig } from "@tallo/contracts";
import { arr, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { IGNORED_FIELDS as AMAZON_IGNORED, amazon } from "../src/amazon/index.ts";
import { IGNORED_FIELDS as APPLE_IGNORED, apple } from "../src/apple/index.ts";
import { IGNORED_FIELDS as ASHBY_IGNORED, ashby } from "../src/ashby/index.ts";
import { IGNORED_FIELDS as BAMBOOHR_IGNORED, bamboohr } from "../src/bamboohr/index.ts";
import { IGNORED_FIELDS as BESTBUY_IGNORED, bestbuy } from "../src/bestbuy/index.ts";
import { IGNORED_FIELDS as BREEZY_IGNORED, breezy } from "../src/breezy/index.ts";
import { IGNORED_FIELDS as ERICSSON_IGNORED, ericsson } from "../src/ericsson/index.ts";
import { IGNORED_FIELDS as FEDEX_IGNORED, fedex } from "../src/fedex/index.ts";
import { IGNORED_FIELDS as GEM_IGNORED, gem } from "../src/gem/index.ts";
import { IGNORED_FIELDS as GOLDMAN_IGNORED, goldman } from "../src/goldman/index.ts";
import { IGNORED_FIELDS as GOOGLE_IGNORED, google } from "../src/google/index.ts";
import { IGNORED_FIELDS as GREENHOUSE_IGNORED, greenhouse } from "../src/greenhouse/index.ts";
import { IGNORED_FIELDS as IBM_IGNORED, ibm } from "../src/ibm/index.ts";
import { IGNORED_FIELDS as ICIMS_IGNORED, icims } from "../src/icims/index.ts";
import { IGNORED_FIELDS as JOBVITE_IGNORED, jobvite } from "../src/jobvite/index.ts";
import { IGNORED_FIELDS as LEVER_IGNORED, lever } from "../src/lever/index.ts";
import { IGNORED_FIELDS as META_IGNORED, meta } from "../src/meta/index.ts";
import { IGNORED_FIELDS as MICROSOFT_IGNORED, microsoft } from "../src/microsoft/index.ts";
import {
  IGNORED_FIELDS as MORGANSTANLEY_IGNORED,
  morganstanley,
} from "../src/morganstanley/index.ts";
import { IGNORED_FIELDS as NETFLIX_IGNORED, netflix } from "../src/netflix/index.ts";
import { IGNORED_FIELDS as ORACLE_IGNORED, oraclecloud } from "../src/oraclecloud/index.ts";
import { IGNORED_FIELDS as PERSONIO_IGNORED, personio } from "../src/personio/index.ts";
import { IGNORED_FIELDS as PHENOM_IGNORED, phenom } from "../src/phenom/index.ts";
import { IGNORED_FIELDS as PINPOINT_IGNORED, pinpoint } from "../src/pinpoint/index.ts";
import { IGNORED_FIELDS as QUALCOMM_IGNORED, qualcomm } from "../src/qualcomm/index.ts";
import { IGNORED_FIELDS as RADANCY_IGNORED, radancy } from "../src/radancy/index.ts";
import { IGNORED_FIELDS as RECRUITEE_IGNORED, recruitee } from "../src/recruitee/index.ts";
import { IGNORED_FIELDS as RIPPLING_IGNORED, rippling } from "../src/rippling/index.ts";
import {
  IGNORED_FIELDS as SMARTRECRUITERS_IGNORED,
  smartrecruiters,
} from "../src/smartrecruiters/index.ts";
import { IGNORED_FIELDS as STARBUCKS_IGNORED, starbucks } from "../src/starbucks/index.ts";
import {
  IGNORED_FIELDS as SUCCESSFACTORS_IGNORED,
  successfactors,
} from "../src/successfactors/index.ts";
import { IGNORED_FIELDS as TEAMTAILOR_IGNORED, teamtailor } from "../src/teamtailor/index.ts";
import { IGNORED_FIELDS as TIKTOK_IGNORED, tiktok } from "../src/tiktok/index.ts";
import { IGNORED_FIELDS as WALMART_IGNORED, walmart } from "../src/walmart/index.ts";
import { IGNORED_FIELDS as WORKABLE_IGNORED, workable } from "../src/workable/index.ts";
import { IGNORED_FIELDS as WORKDAY_IGNORED, workday } from "../src/workday/index.ts";
import { uncoveredFields } from "./field-coverage.ts";
import { drain, fixture, source as makeSource, textCtx, textFixture } from "./helpers.ts";
import { fixtureCases } from "./map-fixtures.ts";

interface FixturePosting {
  posting: RawPosting;
  source: SourceConfig;
}

const ignoredByPlatform: Record<string, readonly string[]> = {
  amazon: AMAZON_IGNORED,
  apple: APPLE_IGNORED,
  ashby: ASHBY_IGNORED,
  bamboohr: BAMBOOHR_IGNORED,
  bestbuy: BESTBUY_IGNORED,
  breezy: BREEZY_IGNORED,
  fedex: FEDEX_IGNORED,
  gem: GEM_IGNORED,
  goldman: GOLDMAN_IGNORED,
  google: GOOGLE_IGNORED,
  greenhouse: GREENHOUSE_IGNORED,
  ibm: IBM_IGNORED,
  icims: ICIMS_IGNORED,
  jobvite: JOBVITE_IGNORED,
  lever: LEVER_IGNORED,
  meta: META_IGNORED,
  oraclecloud: ORACLE_IGNORED,
  personio: PERSONIO_IGNORED,
  phenom: PHENOM_IGNORED,
  pinpoint: PINPOINT_IGNORED,
  radancy: RADANCY_IGNORED,
  recruitee: RECRUITEE_IGNORED,
  rippling: RIPPLING_IGNORED,
  smartrecruiters: SMARTRECRUITERS_IGNORED,
  successfactors: SUCCESSFACTORS_IGNORED,
  teamtailor: TEAMTAILOR_IGNORED,
  tiktok: TIKTOK_IGNORED,
  walmart: WALMART_IGNORED,
  workable: WORKABLE_IGNORED,
  workday: WORKDAY_IGNORED,
  ericsson: ERICSSON_IGNORED,
  microsoft: MICROSOFT_IGNORED,
  morganstanley: MORGANSTANLEY_IGNORED,
  netflix: NETFLIX_IGNORED,
  qualcomm: QUALCOMM_IGNORED,
  starbucks: STARBUCKS_IGNORED,
};

const platformsById = {
  amazon,
  apple,
  ashby,
  bamboohr,
  bestbuy,
  breezy,
  fedex,
  gem,
  goldman,
  google,
  greenhouse,
  ibm,
  icims,
  jobvite,
  lever,
  meta,
  oraclecloud,
  personio,
  phenom,
  pinpoint,
  radancy,
  recruitee,
  rippling,
  smartrecruiters,
  successfactors,
  teamtailor,
  tiktok,
  walmart,
  workable,
  workday,
  ericsson,
  microsoft,
  morganstanley,
  netflix,
  qualcomm,
  starbucks,
};

const casesPromise = fixtureCases();

async function icimsPortalCards(html: string, src: SourceConfig): Promise<RawPosting[]> {
  return (await drain(icims.list(src, textCtx(html).ctx))).items;
}

/** Other recorded fixture payloads beyond the one case in map-fixtures. */
async function extraCases(id: string, source: SourceConfig): Promise<FixturePosting[]> {
  switch (id) {
    case "greenhouse":
      return arr(obj(fixture("greenhouse-list")).jobs).map((job) => ({
        posting: { id: String(obj(job).id), listing: job },
        source,
      }));
    case "lever":
      return arr(fixture("lever-list")).map((job, index) => ({
        posting: { id: `extra-${index}`, listing: job },
        source,
      }));
    case "ashby":
      return arr(obj(fixture("ashby-list")).jobs).map((job, index) => ({
        posting: { id: `extra-${index}`, listing: job },
        source,
      }));
    case "smartrecruiters":
      return arr(obj(fixture("smartrecruiters-list")).content).map((row, index) => ({
        posting: { id: `extra-${index}`, listing: row },
        source,
      }));
    case "workable":
      return arr(obj(fixture("workable-list")).jobs).map((job, index) => ({
        posting: { id: `extra-${index}`, listing: job },
        source,
      }));
    case "workday": {
      const rows = [
        ...arr(obj(fixture("workday-list")).jobPostings),
        ...arr(obj(fixture("workday-accenture-list")).jobPostings),
      ];
      return rows
        .filter((row) => typeof obj(row).externalPath === "string")
        .map((row) => ({
          posting: { id: String(obj(row).externalPath), listing: row },
          source,
        }));
    }
    case "oraclecloud": {
      const rows = arr(obj(arr(obj(fixture("oraclecloud-list")).items)[0]).requisitionList);
      return rows.map((row, index) => ({
        posting: { id: `extra-${index}`, listing: row },
        source,
      }));
    }
    case "icims": {
      const jibeSrc = makeSource("icims", "careers-githubinc", { jibeHost: "www.github.careers" });
      const cards = await icimsPortalCards(
        textFixture("icims-list.html").replace(/<link rel="next"[^>]*\/>/, ""),
        source,
      );
      const facility = await icimsPortalCards(textFixture("icims-list-facility.html"), source);
      const sectionsDetail = await icims.detail?.(
        source,
        cards[0]!,
        textCtx(textFixture("icims-job-sections.html")).ctx,
      );
      const sectionsPosting: RawPosting = { ...cards[0]!, detail: sectionsDetail };
      const jibe = fixture("icims-jibe-list") as { jobs: Json[] };
      const jibePostings = jibe.jobs.map((row, index): RawPosting => {
        const data = obj(row).data;
        return { id: `jibe-${String(obj(data).req_id ?? index)}`, listing: row };
      });
      return [
        ...cards.map((posting) => ({ posting, source })),
        ...facility.map((posting) => ({ posting, source })),
        { posting: sectionsPosting, source },
        ...jibePostings.map((posting) => ({ posting, source: jibeSrc })),
      ];
    }
    case "bamboohr": {
      const list = obj(fixture("bamboohr-list"));
      const detail = obj(fixture("bamboohr-detail")).result;
      return arr(list.result).map((listing, index) => ({
        posting: {
          id: String(obj(listing).id),
          listing,
          ...(index === 0 ? { detail } : {}),
        },
        source,
      }));
    }
    case "personio": {
      const names = [
        "personio-list.xml",
        "personio-detail-en.xml",
        "personio-offices.xml",
        "personio-salary.xml",
      ];
      const cases: FixturePosting[] = [];
      for (const name of names) {
        const { items } = await drain(personio.list(source, textCtx(textFixture(name)).ctx));
        cases.push(...items.map((posting) => ({ posting, source })));
      }
      return cases;
    }
    case "recruitee":
      return arr(obj(fixture("recruitee-list")).offers).map((listing) => ({
        posting: { id: String(obj(listing).id), listing },
        source,
      }));
    case "teamtailor": {
      const { items } = await drain(
        teamtailor.list(source, textCtx(textFixture("teamtailor-list.rss")).ctx),
      );
      return items.map((posting) => ({ posting, source }));
    }
    case "breezy": {
      const rows = arr(fixture("breezy-list"));
      const first = rows[0]!;
      const detail = await breezy.detail?.(
        source,
        { id: String(obj(first).id), listing: first },
        textCtx(textFixture("breezy-detail.html")).ctx,
      );
      return rows.map((listing, index) => ({
        posting: {
          id: String(obj(listing).id),
          listing,
          ...(index === 0 ? { detail } : {}),
        },
        source,
      }));
    }
    case "pinpoint":
      return arr(obj(fixture("pinpoint-list")).data).map((listing, index) => ({
        posting: { id: index === 0 ? "565960" : "565961", listing },
        source,
      }));
    case "rippling":
      return arr(fixture("rippling-list")).map((listing, index) => ({
        posting: {
          id: String(obj(listing).uuid),
          listing,
          ...(index === 1 ? { detail: fixture("rippling-detail") } : {}),
        },
        source,
      }));
    case "jobvite": {
      const { items } = await drain(
        jobvite.list(source, textCtx(textFixture("jobvite-feed.xml")).ctx),
      );
      return items.map((posting) => ({ posting, source }));
    }
    case "gem":
      return arr(fixture("gem-list")).map((listing) => ({
        posting: { id: String(obj(listing).id), listing },
        source,
      }));
    case "phenom": {
      const rows = arr(obj(obj(obj(fixture("phenom-list")).refineSearch).data).jobs);
      const driver = await phenom.detail?.(
        source,
        { id: String(obj(rows[0]).jobId), listing: rows[0]! },
        textCtx(textFixture("phenom-driver-page.html")).ctx,
      );
      const corp = await phenom.detail?.(
        source,
        { id: String(obj(rows[1]).jobId), listing: rows[1]! },
        textCtx(textFixture("phenom-corp-page.html")).ctx,
      );
      return [
        { posting: { id: String(obj(rows[0]).jobId), listing: rows[0]!, detail: driver }, source },
        { posting: { id: String(obj(rows[1]).jobId), listing: rows[1]!, detail: corp }, source },
      ];
    }
    case "successfactors": {
      const sap = makeSource("successfactors", "careers.sap.com");
      const posting = {
        id: "1451503133",
        listing: {
          id: "1451503133",
          url: "https://careers.sap.com/job/Tokyo-High-tech-Business-Process-Senior-Consultant-Japan-Toky-100-0004/1451503133/",
        },
      };
      const detail = await successfactors.detail?.(
        sap,
        posting,
        textCtx(textFixture("successfactors-sap-job.html")).ctx,
      );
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
      return [
        { posting: { ...posting, detail }, source: sap },
        { posting: { ...streetPosting, detail: streetDetail }, source: sap },
      ];
    }
    case "radancy":
      return [
        {
          posting: { id: "103623609872", listing: {}, detail: fixture("radancy-att-detail") },
          source,
        },
        {
          posting: {
            id: "103627694736",
            listing: {},
            detail: fixture("radancy-walgreens-detail"),
          },
          source,
        },
      ];
    case "amazon":
      return [
        ...arr(obj(fixture("amazon-list")).jobs),
        ...arr(obj(fixture("amazon-virtual-list")).jobs),
      ].map((listing, index) => ({
        posting: { id: String(10_610_000 + index), listing },
        source,
      }));
    case "apple": {
      const listing = obj(arr(obj(obj(fixture("apple-list")).res).searchResults)[1]);
      return [
        {
          posting: {
            id: "PIPE-114438210",
            listing,
            detail: obj(fixture("apple-detail-pipe")).res,
          },
          source,
        },
      ];
    }
    case "bestbuy": {
      const job = (name: string): Json => {
        const page = fixture(name) as {
          result: {
            containers: {
              rows: { columns: { widgets: { widget: { data: { job: Json } } }[] }[] }[];
            }[];
          };
        };
        return page.result.containers[0]!.rows[0]!.columns[0]!.widgets[0]!.widget.data.job;
      };
      return [
        { id: "1056996BR", page: "bestbuy-store-page" },
        { id: "1056984BR", page: "bestbuy-paid-page" },
      ].map(({ id, page }) => ({
        posting: {
          id,
          listing: {
            id,
            url: `https://jobs.bestbuy.com/bby?id=job_details&req_id=${id}`,
            lastmod: "2026-11-22",
          },
          detail: { job: job(page) },
        },
        source,
      }));
    }
    case "fedex": {
      const cases: FixturePosting[] = [];
      for (const [id, file] of [
        ["P25-394285-1", "fedex-us-page.html"],
        ["0021BDBF8A5EDEF98008A1D096752FC3", "fedex-eu-page.html"],
      ] as const) {
        const posting = { id, listing: { id, url: `https://careers.fedex.com/a/job/${id}` } };
        const detail = await fedex.detail?.(source, posting, textCtx(textFixture(file)).ctx);
        cases.push({ posting: { ...posting, detail }, source });
      }
      return cases;
    }
    case "goldman":
      return arr(obj(obj(obj(fixture("goldman-list")).data).roleSearch).items).map(
        (listing, index) => ({ posting: { id: String(index + 1), listing }, source }),
      );
    case "google": {
      const ctx: CollectContext = {
        http: {
          getJson: async () => {
            throw new Error("unexpected getJson");
          },
          postJson: async () => {
            throw new Error("unexpected postJson");
          },
          getText: async (url) => ({
            status: 200,
            url,
            data: url.includes("page=2")
              ? textFixture("google-list-2.html")
              : textFixture("google-list-1.html"),
          }),
        },
        maxPostings: 1000,
        record: () => {},
      };
      const { items } = await drain(google.list(source, ctx));
      return items.map((posting) => ({ posting, source }));
    }
    case "ibm":
      return arr(obj(obj(fixture("ibm-list")).hits).hits).map((listing, index) => ({
        posting: { id: String(200_000 + index), listing },
        source,
      }));
    case "meta": {
      const root = obj(obj(obj(fixture("meta-list")).data).job_search_with_featured_jobs_v2);
      return [...arr(root.all_jobs), ...arr(root.featured_jobs)].map((listing, index) => ({
        posting: { id: String(obj(listing).id ?? index), listing },
        source,
      }));
    }
    case "tiktok":
      return arr(obj(obj(fixture("tiktok-list")).data).job_post_list).map((listing, index) => ({
        posting: { id: String(index + 1), listing },
        source,
      }));
    case "walmart": {
      const id = "R-1075582";
      return [
        {
          posting: {
            id,
            listing: { id, url: `https://careers.walmart.com/us/en/jobs/${id}` },
            detail: fixture("walmart-detail-org"),
          },
          source,
        },
      ];
    }
    case "netflix": {
      const rows = arr(obj(fixture("netflix-list")).positions);
      return [
        {
          posting: {
            id: "790319610169",
            listing: rows[1]!,
            detail: fixture("netflix-detail-remote"),
          },
          source,
        },
        { posting: { id: "790319610169", listing: rows[1]! }, source },
      ];
    }
    default:
      return [];
  }
}

function coverageSpec(id: string, ignored: readonly string[]) {
  if (id === "google") return { ignored, indexed: true };
  if (id === "walmart") return { ignored, copied: ["detail.jobDetails.profileMapping"] };
  return ignored;
}

describe("every fixture leaf path is mapped or documented as ignored", () => {
  it.each(Object.keys(platformsById))("%s", async (id) => {
    const entry = (await casesPromise).find((c) => c.platform === id);
    expect(entry, id).toBeDefined();
    const platform = platformsById[id as keyof typeof platformsById];
    const ignored = ignoredByPlatform[id]!;
    const postings: FixturePosting[] = [
      { posting: entry!.posting, source: entry!.source },
      ...(await extraCases(id, entry!.source)),
    ];
    const uncovered = new Set<string>();
    for (const { posting, source: caseSource } of postings) {
      for (const field of uncoveredFields(platform, caseSource, posting, coverageSpec(id, ignored)))
        uncovered.add(field);
    }
    expect([...uncovered].sort(), id).toEqual([]);
  });
});
