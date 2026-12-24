import type { Json, Platform, RawPosting, SourceConfig } from "@tallo/contracts";
import { arr, isObject, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { IGNORED_FIELDS as ASHBY_IGNORED, ashby } from "../src/ashby/index.ts";
import { IGNORED_FIELDS as GREENHOUSE_IGNORED, greenhouse } from "../src/greenhouse/index.ts";
import { IGNORED_FIELDS as ICIMS_IGNORED, icims } from "../src/icims/index.ts";
import { IGNORED_FIELDS as LEVER_IGNORED, lever } from "../src/lever/index.ts";
import { IGNORED_FIELDS as ORACLE_IGNORED, oraclecloud } from "../src/oraclecloud/index.ts";
import {
  IGNORED_FIELDS as SMARTRECRUITERS_IGNORED,
  smartrecruiters,
} from "../src/smartrecruiters/index.ts";
import { IGNORED_FIELDS as WORKABLE_IGNORED, workable } from "../src/workable/index.ts";
import { IGNORED_FIELDS as WORKDAY_IGNORED, workday } from "../src/workday/index.ts";
import { drain, fixture, source, textCtx, textFixture } from "./helpers.ts";
import { fixtureCases } from "./map-fixtures.ts";

function leafPaths(value: Json | undefined, path = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const entry of value) leafPaths(entry, `${path}[]`, out);
  else if (isObject(value))
    for (const [key, entry] of Object.entries(value))
      leafPaths(entry, path ? `${path}.${key}` : key, out);
  else if (path) out.add(path);
  return out;
}

function track(value: Json | undefined, path: string, reads: Set<string>): Json | undefined {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(value, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !Array.isArray(target))
        reads.add(`${path}.${prop}`.replace(/^\./, ""));
      const next = Reflect.get(target, prop, receiver) as Json | undefined;
      const segment =
        Array.isArray(target) && /^\d+$/.test(String(prop)) ? "[]" : `.${String(prop)}`;
      return typeof prop === "string"
        ? track(next, `${path}${segment}`.replace(/^\./, ""), reads)
        : next;
    },
  }) as Json;
}

const normalize = (path: string) => path.replace(/^(listing|detail)\.?/, "").replaceAll("[]", "");

/** Leaf paths the payload has that map neither reads nor documents as ignored. */
function unclassified(
  platform: Platform,
  posting: RawPosting,
  src: SourceConfig,
  ignored: readonly string[],
): string[] {
  const leaves = new Set<string>();
  for (const path of leafPaths(posting.listing, "listing")) leaves.add(path);
  if (posting.detail !== undefined)
    for (const path of leafPaths(posting.detail, "detail")) leaves.add(path);
  const reads = new Set<string>();
  platform.map(
    {
      ...posting,
      listing: track(posting.listing, "listing", reads)!,
      ...(posting.detail === undefined ? {} : { detail: track(posting.detail, "detail", reads) }),
    },
    src,
  );
  const mapped = new Set([...reads].map(normalize));
  const ignoredPaths = new Set(ignored.map(normalize));
  return [...leaves]
    .filter((path) => {
      const key = normalize(path);
      return !mapped.has(key) && !ignoredPaths.has(key);
    })
    .sort();
}

const casesPromise = fixtureCases();

async function icimsPortalCards(html: string, src: SourceConfig): Promise<RawPosting[]> {
  return (await drain(icims.list(src, textCtx(html).ctx))).items;
}

describe("every fixture leaf path is mapped or documented as ignored", () => {
  it("greenhouse", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "greenhouse")!;
    const extra = arr(obj(fixture("greenhouse-list")).jobs).map(
      (job): RawPosting => ({ id: String(obj(job).id), listing: job }),
    );
    for (const posting of [base.posting, ...extra])
      expect(unclassified(greenhouse, posting, base.source, GREENHOUSE_IGNORED)).toEqual([]);
  });

  it("lever", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "lever")!;
    const extra = arr(fixture("lever-list")).map(
      (job, index): RawPosting => ({ id: `extra-${index}`, listing: job }),
    );
    for (const posting of [base.posting, ...extra])
      expect(unclassified(lever, posting, base.source, LEVER_IGNORED)).toEqual([]);
  });

  it("ashby", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "ashby")!;
    const extra = arr(obj(fixture("ashby-list")).jobs).map(
      (job, index): RawPosting => ({ id: `extra-${index}`, listing: job }),
    );
    for (const posting of [base.posting, ...extra])
      expect(unclassified(ashby, posting, base.source, ASHBY_IGNORED)).toEqual([]);
  });

  it("smartrecruiters", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "smartrecruiters")!;
    const extra = arr(obj(fixture("smartrecruiters-list")).content).map(
      (row, index): RawPosting => ({ id: `extra-${index}`, listing: row }),
    );
    for (const posting of [base.posting, ...extra])
      expect(unclassified(smartrecruiters, posting, base.source, SMARTRECRUITERS_IGNORED)).toEqual(
        [],
      );
  });

  it("workable", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "workable")!;
    const extra = arr(obj(fixture("workable-list")).jobs).map(
      (job, index): RawPosting => ({ id: `extra-${index}`, listing: job }),
    );
    for (const posting of [base.posting, ...extra])
      expect(unclassified(workable, posting, base.source, WORKABLE_IGNORED)).toEqual([]);
  });

  it("workday", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "workday")!;
    const listRows = [
      ...arr(obj(fixture("workday-list")).jobPostings),
      ...arr(obj(fixture("workday-accenture-list")).jobPostings),
    ];
    const extra = listRows
      .filter((row) => typeof obj(row).externalPath === "string")
      .map((row): RawPosting => ({ id: String(obj(row).externalPath), listing: row }));
    for (const posting of [base.posting, ...extra])
      expect(unclassified(workday, posting, base.source, WORKDAY_IGNORED)).toEqual([]);
  });

  it("oraclecloud", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "oraclecloud")!;
    const rows = arr(obj(arr(obj(fixture("oraclecloud-list")).items)[0]).requisitionList);
    const extra = rows.map((row, index): RawPosting => ({ id: `extra-${index}`, listing: row }));
    for (const posting of [base.posting, ...extra])
      expect(unclassified(oraclecloud, posting, base.source, ORACLE_IGNORED)).toEqual([]);
  });

  it("icims", async () => {
    const base = (await casesPromise).find((entry) => entry.platform === "icims")!;
    const src = source("icims", "careers-patternenergy");
    const jibeSrc = source("icims", "careers-githubinc", { jibeHost: "www.github.careers" });
    const cards = await icimsPortalCards(
      textFixture("icims-list.html").replace(/<link rel="next"[^>]*\/>/, ""),
      src,
    );
    const facility = await icimsPortalCards(textFixture("icims-list-facility.html"), src);
    const sectionsDetail = await icims.detail?.(
      src,
      cards[0]!,
      textCtx(textFixture("icims-job-sections.html")).ctx,
    );
    const sectionsPosting: RawPosting = { ...cards[0]!, detail: sectionsDetail };
    const jibe = fixture("icims-jibe-list") as { jobs: Json[] };
    const jibePostings = jibe.jobs.map((row, index): RawPosting => {
      const data = obj(row).data;
      return { id: `jibe-${String(obj(data).req_id ?? index)}`, listing: row };
    });
    for (const entry of [
      { posting: base.posting, src: base.source },
      ...cards.map((posting) => ({ posting, src })),
      ...facility.map((posting) => ({ posting, src })),
      { posting: sectionsPosting, src },
      ...jibePostings.map((posting) => ({ posting, src: jibeSrc })),
    ]) {
      expect(
        unclassified(icims, entry.posting, entry.src, ICIMS_IGNORED),
        entry.posting.id,
      ).toEqual([]);
    }
  });
});
