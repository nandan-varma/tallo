import { policyFor } from "@tallo/collect";
import type {
  CollectContext,
  Issue,
  Json,
  MappedJob,
  RawPosting,
  SourceConfig,
} from "@tallo/contracts";
import { isObject } from "@tallo/contracts";
import { createHostLimiter, createHttp, type HostLimiter, hostAllowed, podKey } from "@tallo/http";
import { platformFor, platforms } from "@tallo/platforms";
import { LANES } from "./sweep/settings.ts";

/** Wraps JSON so every property read is recorded; unread keys are what a mapper ignores. */
function track(value: Json, path: string, reads: Set<string>): Json;
function track(value: Json | undefined, path: string, reads: Set<string>): Json | undefined;
function track(value: Json | undefined, path: string, reads: Set<string>): Json | undefined {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(value, {
    get(target, prop, receiver) {
      const next = Reflect.get(target, prop, receiver) as Json | undefined;
      const array = Array.isArray(target);
      const index = array && typeof prop === "string" && /^\d+$/.test(prop);
      const segment = index ? `[${prop}]` : `.${String(prop)}`;
      const nextPath = `${path}${segment}`.replace(/^\./, "");
      if (typeof prop === "string") {
        if (!array || (index && (next === null || typeof next !== "object"))) reads.add(nextPath);
      }
      return typeof prop === "string" ? track(next, nextPath, reads) : next;
    },
  }) as Json;
}

function leafPaths(value: Json | undefined, path = "", out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) leafPaths(entry, `${path}[${index}]`, out);
  } else if (isObject(value))
    for (const [k, v] of Object.entries(value)) leafPaths(v, path ? `${path}.${k}` : k, out);
  else if (path) out.add(path);
  return out;
}

export interface Verification {
  source: string;
  listed: number;
  complete: boolean;
  sampled: number;
  issues: Issue[];
  warnings: string[];
  presence: Record<string, string>;
  /** Source fields no part of `map` ever read (they are not stored anywhere). */
  unmapped: string[];
  sample: MappedJob | undefined;
}

const FIELDS = [
  "url",
  "applyUrl",
  "workMode",
  "department",
  "team",
  "employmentType",
  "requisitionId",
  "postedAt",
  "updatedAt",
  "expiresAt",
] as const;

/**
 * The fixed per-host pace a sweep starts a platform at: its lane's perHost and gap, tightened by any platform floor
 * and never faster than the packages/collect host policy (1 request/s for the Eightfold sites, 2.5 s for Qualcomm).
 * `verify` and `discover` use this so a dry run never exceeds production pacing.
 */
export function paceFor(platform: string): { concurrency: number; gapMs: number } {
  const policy = policyFor(platform);
  const lane = LANES.find((l) => l.platforms.includes(platform));
  if (!lane) throw new Error(`No sweep lane for platform ${platform}`);
  const floor = lane.floors?.[platform];
  return {
    concurrency: Math.min(
      policy.concurrency,
      lane.settings.perHost,
      floor?.perHost ?? Number.POSITIVE_INFINITY,
    ),
    gapMs: Math.max(policy.gapMs, lane.settings.gapMs, floor?.gapMs ?? 0),
  };
}

/** The platform that owns a host key; the `x.` fallback maps a pod key (`fa.us2.oraclecloud.com`) to its wildcard. */
function platformOfHost(host: string) {
  return Object.values(platforms).find(
    (p) => hostAllowed(host, p.hosts) || hostAllowed(`x.${host}`, p.hosts),
  );
}

/** One limiter for verify/discover: every host is paced as the sweep would pace its platform. */
export function createVerifyLimiter(): HostLimiter {
  const paceOfHost = (host: string) => {
    const platform = platformOfHost(host);
    if (!platform) throw new Error(`No platform owns host ${host}`);
    return paceFor(platform.id);
  };
  return createHostLimiter({
    hostKey: podKey,
    perHostConcurrency: (host) => paceOfHost(host).concurrency,
    minHostIntervalMs: (host) => paceOfHost(host).gapMs,
  });
}

/** Dry run: list, fetch details for a sample, map, and report quality. Writes nothing. */
export async function verifySource(
  source: SourceConfig,
  sampleSize = 5,
  fetchImpl?: typeof fetch,
  limiter?: HostLimiter,
  fullList = false,
): Promise<Verification> {
  const platform = platformFor(source);
  const issues: Issue[] = [];
  const paced = limiter ?? createVerifyLimiter();
  const ctx: CollectContext = {
    http: createHttp({
      allowedHosts: platform.hosts,
      limiter: paced,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    }),
    maxPostings: fullList ? Number.MAX_SAFE_INTEGER : sampleSize,
    record: (i) => void issues.push(i),
  };
  const listed: RawPosting[] = [];
  let complete = false;
  const gen = platform.list(source, ctx);
  for (;;) {
    const next = await gen.next();
    if (next.done) {
      complete = next.value.complete;
      break;
    }
    listed.push(next.value);
    if (!fullList && listed.length >= sampleSize) {
      await gen.return({ complete: false, emptyIsAuthoritative: false });
      break;
    }
  }

  const reads = new Set<string>();
  const present = new Set<string>();
  const unread = new Set<string>();
  const mapped: MappedJob[] = [];
  const warnings: string[] = [];
  for (const posting of fullList ? listed.slice(0, sampleSize) : listed) {
    const full: RawPosting = platform.detail
      ? { ...posting, detail: await platform.detail(source, posting, ctx) }
      : posting;
    const seen = new Set<string>();
    const job = platform.map(
      {
        ...full,
        listing: track(full.listing, "listing", seen),
        ...(full.detail === undefined ? {} : { detail: track(full.detail, "detail", seen) }),
      },
      source,
    );
    mapped.push(job);
    for (const k of seen) reads.add(k);
    for (const p of leafPaths(full.listing, "listing")) unread.add(p);
    if (full.detail !== undefined) for (const p of leafPaths(full.detail, "detail")) unread.add(p);
    if (!job.title) warnings.push(`${posting.id}: empty title`);
    if (job.description.length < 80)
      warnings.push(`${posting.id}: description is ${job.description.length} chars`);
    if (job.locations.length === 0) warnings.push(`${posting.id}: no locations`);
    if (!job.url) warnings.push(`${posting.id}: no url`);
    if (job.compensation.length) present.add("compensation");
    if (job.experience.length) present.add("experience");
    for (const f of FIELDS) if (job[f] !== undefined) present.add(f);
  }
  const presence = Object.fromEntries(
    ["compensation", "experience", ...FIELDS].map((f) => [
      f,
      present.has(f) ? "present" : "absent",
    ]),
  );
  // Listing and detail overlap (the detail repeats listing fields), so compare without the prefix.
  const bare = (p: string) => p.replace(/^(listing|detail)\.?/, "").replace(/\[\]/g, "");
  const readPaths = [...reads].map(bare);
  // A path is mapped if it, or a descendant, was read: reading `a.b` means `a` was traversed.
  const unmapped = [...unread]
    .filter((p) => !readPaths.some((r) => r === bare(p) || bare(p).startsWith(`${r}.`)))
    .sort()
    .slice(0, 80);
  return {
    source: source.id,
    listed: listed.length,
    complete,
    sampled: mapped.length,
    issues,
    warnings,
    presence,
    unmapped,
    sample: mapped[0],
  };
}
