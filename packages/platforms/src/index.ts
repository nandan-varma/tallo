import type { Platform, SourceConfig } from "@tallo/contracts";
import { amazon } from "./amazon/index.ts";
import { apple } from "./apple/index.ts";
import { ashby } from "./ashby/index.ts";
import { bamboohr, requestHosts as bamboohrHosts } from "./bamboohr/index.ts";
import { bestbuy, requestHosts as bestbuyHosts } from "./bestbuy/index.ts";
import { breezy, requestHosts as breezyHosts } from "./breezy/index.ts";
import { ericsson } from "./ericsson/index.ts";
import { fedex } from "./fedex/index.ts";
import { gem } from "./gem/index.ts";
import { goldman } from "./goldman/index.ts";
import { google } from "./google/index.ts";
import { greenhouse, requestHosts as greenhouseHosts } from "./greenhouse/index.ts";
import { ibm } from "./ibm/index.ts";
import { icims, requestHosts as icimsHosts } from "./icims/index.ts";
import { jobvite } from "./jobvite/index.ts";
import { lever, requestHosts as leverHosts } from "./lever/index.ts";
import { meta } from "./meta/index.ts";
import { microsoft } from "./microsoft/index.ts";
import { morganstanley } from "./morganstanley/index.ts";
import { netflix } from "./netflix/index.ts";
import { oraclecloud, requestHosts as oracleHosts } from "./oraclecloud/index.ts";
import { personio, requestHosts as personioHosts } from "./personio/index.ts";
import { phenom, requestHosts as phenomHosts } from "./phenom/index.ts";
import { pinpoint, requestHosts as pinpointHosts } from "./pinpoint/index.ts";
import { qualcomm } from "./qualcomm/index.ts";
import { radancy, requestHosts as radancyHosts } from "./radancy/index.ts";
import { recruitee, requestHosts as recruiteeHosts } from "./recruitee/index.ts";
import { rippling } from "./rippling/index.ts";
import { smartrecruiters } from "./smartrecruiters/index.ts";
import { starbucks } from "./starbucks/index.ts";
import { successfactors, requestHosts as successfactorsHosts } from "./successfactors/index.ts";
import { teamtailor, requestHosts as teamtailorHosts } from "./teamtailor/index.ts";
import { tiktok } from "./tiktok/index.ts";
import { walmart } from "./walmart/index.ts";
import { workable } from "./workable/index.ts";
import { workday, requestHosts as workdayHosts } from "./workday/index.ts";

/** Register a platform here once; nothing else needs to change. */
export const platforms: Record<string, Platform> = Object.fromEntries(
  [
    amazon,
    jobvite,
    icims,
    greenhouse,
    lever,
    ashby,
    smartrecruiters,
    workday,
    oraclecloud,
    netflix,
    personio,
    workable,
    recruitee,
    teamtailor,
    bamboohr,
    google,
    apple,
    meta,
    microsoft,
    ibm,
    goldman,
    rippling,
    gem,
    pinpoint,
    breezy,
    walmart,
    radancy,
    starbucks,
    successfactors,
    fedex,
    phenom,
    bestbuy,
    successfactors,
    qualcomm,
    morganstanley,
    ericsson,
    tiktok,
  ].map((p) => [p.id, p]),
);

export function platformFor(source: SourceConfig): Platform {
  const platform = platforms[source.platform];
  if (!platform) throw new Error(`Unknown platform: ${source.platform}`);
  platform.validate(source);
  return platform;
}

/**
 * The concrete host keys one board will request, for breaker gating. Multi-host/derived-host platforms use
 * helpers next to their URL builders; single fixed-host platforms use their one allowlist host; unknown
 * platforms return [] (the runner still adds hosts seen from that board's requests).
 */
export function requestHosts(source: SourceConfig): string[] {
  switch (source.platform) {
    case "greenhouse":
      return greenhouseHosts(source);
    case "lever":
      return leverHosts(source);
    case "personio":
      return personioHosts(source);
    case "teamtailor":
      return teamtailorHosts(source);
    case "recruitee":
      return recruiteeHosts(source);
    case "breezy":
      return breezyHosts(source);
    case "bamboohr":
      return bamboohrHosts(source);
    case "pinpoint":
      return pinpointHosts(source);
    case "icims":
      return icimsHosts(source);
    case "phenom":
      return phenomHosts(source);
    case "radancy":
      return radancyHosts(source);
    case "successfactors":
      return successfactorsHosts(source);
    case "bestbuy":
      return bestbuyHosts(source);
    case "oraclecloud":
      return oracleHosts(source);
    case "workday":
      return workdayHosts(source);
    case "qualcomm":
      return ["careers.qualcomm.com"];
    case "morganstanley":
      return ["morganstanley.eightfold.ai"];
    case "ericsson":
      return ["jobs.ericsson.com"];
    case "tiktok":
      return ["api.lifeattiktok.com"];
    default: {
      const hosts = platforms[source.platform]?.hosts ?? [];
      return hosts.length === 1 && !hosts[0]!.includes("*") ? [hosts[0]!] : [];
    }
  }
}

export const allowedHosts = (): string[] => Object.values(platforms).flatMap((p) => p.hosts);

export * from "./kit.ts";
export {
  amazon,
  apple,
  ashby,
  bamboohr,
  bestbuy,
  breezy,
  ericsson,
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
  microsoft,
  morganstanley,
  netflix,
  oraclecloud,
  personio,
  phenom,
  pinpoint,
  qualcomm,
  radancy,
  recruitee,
  rippling,
  smartrecruiters,
  starbucks,
  successfactors,
  teamtailor,
  tiktok,
  walmart,
  workable,
  workday,
};
