import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Json, RawPosting, WorkMode } from "@tallo/contracts";
import { arr, isObject, obj, str } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { WORK_MODES as AMAZON_MODES } from "../src/amazon/index.ts";
import { WORK_MODES as ASHBY_MODES } from "../src/ashby/index.ts";
import { LOCATION_TYPES as BAMBOOHR_MODES } from "../src/bamboohr/index.ts";
import { WORK_MODES as BREEZY_MODES } from "../src/breezy/index.ts";
import { WORK_MODES as EIGHTFOLD_MODES } from "../src/eightfold/index.ts";
import { WORK_MODES as GEM_MODES } from "../src/gem/index.ts";
import { WORK_MODES as GREENHOUSE_MODES } from "../src/greenhouse/index.ts";
import { WORK_MODES as IBM_MODES } from "../src/ibm/index.ts";
import { platforms } from "../src/index.ts";
import { WORK_MODES as JOBVITE_MODES } from "../src/jobvite/index.ts";
import { WORK_MODES as LEVER_MODES } from "../src/lever/index.ts";
import { WORK_MODES as NETFLIX_MODES } from "../src/netflix/index.ts";
import { WORK_MODES as ORACLE_MODES } from "../src/oraclecloud/index.ts";
import { WORK_MODES as PINPOINT_MODES } from "../src/pinpoint/index.ts";
import { WORK_MODES as TEAMTAILOR_MODES } from "../src/teamtailor/index.ts";
import { WORK_MODES as WORKDAY_MODES } from "../src/workday/index.ts";
import { type FixtureCase, fixtureCases } from "./map-fixtures.ts";

const SNAPSHOT_DIR = new URL("./__snapshots__/", import.meta.url);
const snapshotPath = (platform: string) =>
  new URL(`./__snapshots__/map-${platform}.json`, import.meta.url);
const normalized = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

describe("platform map snapshots", () => {
  it("match committed per-platform snapshots and bump their version", async () => {
    const cases = await fixtureCases();
    expect(new Set(cases.map((entry) => entry.platform))).toEqual(new Set(Object.keys(platforms)));
    if (process.env.UPDATE_MAP_SNAPSHOTS === "1") mkdirSync(SNAPSHOT_DIR, { recursive: true });
    for (const entry of cases) {
      const platform = platforms[entry.platform];
      if (!platform) throw new Error(`missing platform ${entry.platform}`);
      const output = normalized(platform.map(entry.posting, entry.source));
      const file = snapshotPath(entry.platform);
      if (process.env.UPDATE_MAP_SNAPSHOTS === "1") {
        writeFileSync(
          file,
          `${JSON.stringify({ version: platform.version, jobs: [output] }, null, 2)}\n`,
        );
        continue;
      }
      if (!existsSync(file))
        throw new Error(
          `Missing map snapshot ${fileURLToPath(file)}. Run UPDATE_MAP_SNAPSHOTS=1 vitest run packages/platforms/test/map-snapshots.test.ts after reviewing the map output.`,
        );
      const snapshot = JSON.parse(readFileSync(file, "utf8")) as { version: number; jobs: Json[] };
      const stored = snapshot.jobs[0];
      if (JSON.stringify(output) !== JSON.stringify(stored)) {
        if (platform.version === snapshot.version)
          throw new Error(
            `${entry.platform}: map output changed while version stayed ${platform.version}. Review the output change, bump the platform version, and update ${fileURLToPath(file)}.`,
          );
        throw new Error(
          `${entry.platform}: map output differs from its committed snapshot. Review the change and update ${fileURLToPath(file)}.`,
        );
      }
      if (platform.version !== snapshot.version)
        throw new Error(
          `${entry.platform}: snapshot records version ${snapshot.version} but the platform version is ${platform.version}. Update ${fileURLToPath(file)} after reviewing the map output.`,
        );
    }
  });
});

describe("guardrail assertions over recorded fixtures", () => {
  it("never fabricates a requisition id equal to the posting id", async () => {
    for (const entry of await fixtureCases()) {
      const platform = platforms[entry.platform]!;
      const job = platform.map(entry.posting, entry.source);
      if (job.requisitionId === undefined || job.requisitionId !== entry.posting.id) continue;
      expect(
        sourceStatesRequisition(entry.posting, entry.posting.id),
        `${entry.platform}: requisitionId ${job.requisitionId} equals postingId but no source field states it`,
      ).toBe(true);
    }
  });

  it("never invents location text absent from the source payload", async () => {
    for (const entry of await fixtureCases()) {
      const platform = platforms[entry.platform]!;
      const job = platform.map(entry.posting, entry.source);
      const leaves = sourceLocationStrings(entry.posting);
      for (const location of job.locations) {
        for (const token of location.text
          .split(/[,;|]/)
          .map((part) => part.trim().toLowerCase())
          .filter(Boolean)) {
          const present = leaves.some((text) => text.includes(token));
          expect(
            present,
            `${entry.platform}: location text ${JSON.stringify(location.text)} (piece ${JSON.stringify(token)}) is absent from the source payload`,
          ).toBe(true);
        }
      }
    }
  });

  it("only maps a work mode when the fixture's dedicated field is in its vocabulary", async () => {
    for (const entry of await fixtureCases()) {
      const platform = platforms[entry.platform]!;
      const job = platform.map(entry.posting, entry.source);
      if (job.workMode === undefined) continue;
      expect(
        modeJustified(entry, job.workMode),
        `${entry.platform}: workMode ${job.workMode} is not justified by a dedicated source field in the reviewed vocabulary`,
      ).toBe(true);
    }
  });
});

const REQUISITION_KEY =
  /req|job_?number|job_?id|jobreq|identifier|source_?id|position_?id|ref_?number|auto_req|req_?id/i;

function sourceStatesRequisition(posting: RawPosting, value: string): boolean {
  const visit = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(visit);
    if (!isObject(node)) return false;
    for (const [key, entry] of Object.entries(node)) {
      if (REQUISITION_KEY.test(key)) {
        if (entry === value) return true;
        if (JSON.stringify(entry).includes(value)) return true;
      }
      if (visit(entry)) return true;
    }
    return false;
  };
  return visit(posting.listing) || visit(posting.detail);
}

const PROSE_KEY =
  /description|content|body|excerpt|summary|qualification|responsibility|benefit|skills|requirement/i;

function sourceLocationStrings(posting: RawPosting): string[] {
  const leaves: string[] = [];
  const visit = (node: unknown, key = ""): void => {
    if (typeof node === "string") {
      if (node.trim() && !PROSE_KEY.test(key)) leaves.push(node.toLowerCase());
      return;
    }
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, key);
      return;
    }
    if (isObject(node))
      for (const [childKey, entry] of Object.entries(node)) visit(entry, childKey);
  };
  visit(posting.listing);
  visit(posting.detail);
  return leaves;
}

interface ModeEvidence {
  values?: unknown;
  vocab?: Readonly<Record<string, WorkMode>>;
  structured?: WorkMode;
}

function modeEvidence(entry: FixtureCase): ModeEvidence {
  const p = entry.posting;
  const listing = obj(p.listing);
  const detail = obj(p.detail);
  const source = obj(listing._source);
  const data = obj(detail.data);
  const metadata = (): string[] => {
    const out: string[] = [];
    for (const layer of [p.listing, p.detail]) {
      for (const row of arr(obj(layer).metadata)) {
        const name = str(obj(row).name);
        if (name && /workplace|work type|location type/i.test(name))
          out.push(String(obj(row).value));
      }
    }
    return out;
  };
  const amazonTypes = (): string[] =>
    arr(listing.locations).flatMap((value) => {
      const raw = typeof value === "string" ? (JSON.parse(value) as Json) : value;
      return isObject(raw) && typeof raw.type === "string" ? [raw.type] : [];
    });
  switch (entry.platform) {
    case "gem":
      return { values: listing.location_type, vocab: GEM_MODES };
    case "ashby":
      return {
        values: listing.workplaceType,
        vocab: ASHBY_MODES,
        ...(listing.isRemote === true ? { structured: "remote" as const } : {}),
      };
    case "greenhouse":
      return { values: metadata(), vocab: GREENHOUSE_MODES };
    case "oraclecloud":
      return { values: detail.WorkplaceType ?? listing.WorkplaceType, vocab: ORACLE_MODES };
    case "ibm":
      return { values: source.field_keyword_17, vocab: IBM_MODES };
    case "breezy":
      return {
        values: obj(obj(listing.location).remote_details).value,
        vocab: BREEZY_MODES,
        ...(obj(listing.location).is_remote === true ? { structured: "remote" as const } : {}),
      };
    case "pinpoint":
      return { values: listing.workplace_type, vocab: PINPOINT_MODES };
    case "bamboohr":
      return {
        values: obj(detail.jobOpening).locationType ?? listing.locationType,
        vocab: BAMBOOHR_MODES,
        ...(listing.isRemote === true ? { structured: "remote" as const } : {}),
      };
    case "amazon":
      return { values: amazonTypes(), vocab: AMAZON_MODES };
    case "jobvite":
      return { values: listing.remote_x0020_type, vocab: JOBVITE_MODES };
    case "lever":
      return { values: listing.workplaceType, vocab: LEVER_MODES };
    case "netflix":
      return {
        values: detail.work_location_option ?? listing.work_location_option,
        vocab: NETFLIX_MODES,
      };
    case "teamtailor":
      return { values: listing.remoteStatus, vocab: TEAMTAILOR_MODES };
    case "workday":
      return {
        values: obj(obj(detail).jobPostingInfo).remoteType,
        vocab: WORKDAY_MODES,
      };
    case "phenom":
    case "radancy":
      return {
        structured: obj(detail.jsonLd).jobLocationType === "TELECOMMUTE" ? "remote" : undefined,
      };
    case "microsoft":
    case "starbucks":
    case "qualcomm":
    case "morganstanley":
    case "ericsson":
      return {
        values: detail.workLocationOption ?? data.workLocationOption,
        vocab: EIGHTFOLD_MODES,
      };
    case "meta":
      return {
        structured:
          detail.jobPosting && obj(detail.jobPosting).jobLocationType === "TELECOMMUTE"
            ? "remote"
            : undefined,
      };
    case "apple":
      return { structured: obj(detail.res).homeOffice === true ? "remote" : undefined };
    case "workable":
      return { structured: listing.telecommuting === true ? "remote" : undefined };
    case "smartrecruiters": {
      const location = obj(detail.location);
      return {
        structured:
          location.remote === true ? "remote" : location.hybrid === true ? "hybrid" : undefined,
      };
    }
    case "recruitee": {
      const flags = [listing.remote, listing.hybrid, listing.on_site].filter(Boolean).length;
      return {
        structured:
          flags === 1
            ? listing.remote
              ? "remote"
              : listing.hybrid
                ? "hybrid"
                : "onsite"
            : undefined,
      };
    }
    default:
      return {};
  }
}

function modeJustified(entry: FixtureCase, mode: WorkMode): boolean {
  const evidence = modeEvidence(entry);
  if (evidence.structured === mode) return true;
  const vocabulary = evidence.vocab;
  if (!vocabulary) return false;
  const values = Array.isArray(evidence.values)
    ? evidence.values
    : evidence.values === undefined
      ? []
      : [evidence.values];
  return values.some((value) => {
    const label = str(value)?.trim().toLowerCase();
    return label !== undefined && Object.hasOwn(vocabulary, label) && vocabulary[label] === mode;
  });
}
