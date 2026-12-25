import type {
  CollectContext,
  Json,
  JsonObject,
  Platform,
  RawPosting,
  SourceConfig,
  WorkMode,
} from "@tallo/contracts";
import { arr, isObject, num, obj, str } from "@tallo/contracts";
import {
  COMMON_WORK_MODES,
  describe,
  locations,
  PostingGone,
  rows,
  SchemaError,
  workModeOf,
} from "../kit.ts";

/** Workday rejects any larger `limit` with HTTP 400 (checked live: 21, 50, 100, 200, 2000). */
const PAGE = 20;
/**
 * Some boards answer only the first 2,000 results of a query: offset 2000 and beyond wrap to the first
 * page and report total 2000. Others page past it. Either way the slice is split by facet at the cap.
 */
const CAP = 2000;

type Applied = Record<string, string[]>;
interface Leaf {
  param: string;
  id: string;
  count: number;
}
interface State {
  /** False once a real gap is known: a short page, an unsplittable capped slice, or a count mismatch. */
  complete: boolean;
  /** Distinct rows without an externalPath, keyed by their content. They have no id to close on. */
  unidentified: Set<string>;
}

const WD = /^wd\d+$/;
const parts = (s: SourceConfig) => {
  const [tenant, site] = s.key.split("/");
  const wd = String(s.params.wd ?? "");
  if (!tenant || !site || !WD.test(wd))
    throw new Error(`Workday key must be "tenant/site" with params.wd: ${s.key}`);
  return {
    tenant,
    site,
    wd,
    api: `https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}`,
  };
};
export const requestHosts = (s: SourceConfig): string[] => {
  const wd = String(s.params.wd ?? "");
  return WD.test(wd) ? [`${wd}.myworkdayjobs.com`] : [];
};

/** Facet values, flattened across nested groups. A group carries its own `facetParameter`. */
function leaves(facet: JsonObject, param = str(facet.facetParameter) ?? ""): Leaf[] {
  return arr(facet.values).flatMap((v): Leaf[] => {
    const value = obj(v);
    if (Array.isArray(value.values)) return leaves(value, str(value.facetParameter) ?? param);
    const leafId = str(value.id);
    return leafId ? [{ param, id: leafId, count: num(value.count) ?? 0 }] : [];
  });
}

/**
 * The unapplied facet to split a capped slice by. A facet whose leaf counts sum exactly to `total`
 * partitions the slice, so every posting is reachable even for multi-valued facets whose leaves overlap
 * (summing above the total, and missing rows that carry no value). Among exact partitions prefer one
 * whose leaves all fit under the cap, then the fewest leaves. With no exact partition and a total above
 * the cap (a real size, not the cap itself), prefer the facet
 * whose counts cover `total` (a facet summing below it cannot cover every posting) with the smallest
 * summed count, then the smallest largest leaf, so overlapping multi-valued facets do not multiply
 * pages across the tree; otherwise fall back to the facet covering the most jobs, split into the most
 * pieces.
 */
function bestSplit(facets: Json, applied: Applied, total: number): Leaf[] | undefined {
  const options = arr(facets)
    .filter(isObject)
    .map((f) => leaves(f).filter((l) => !applied[l.param]))
    .filter((l) => l.length > 1);
  if (!options.length) return undefined;
  const coverage = (l: Leaf[]) => l.reduce((n, x) => n + x.count, 0);
  const largest = (l: Leaf[]) => Math.max(...l.map((x) => x.count));
  // A total of exactly CAP may be the cap, not the board's size: a facet summing to it proves nothing.
  const exact = total > CAP ? options.filter((l) => coverage(l) === total) : [];
  if (exact.length) {
    const fits = exact.filter((l) => largest(l) <= CAP);
    const pool = fits.length ? fits : exact;
    return pool.sort((a, b) => a.length - b.length || largest(a) - largest(b))[0];
  }
  const covering = total > CAP ? options.filter((l) => coverage(l) >= total) : [];
  if (!covering.length)
    return options.sort((a, b) => coverage(b) - coverage(a) || b.length - a.length)[0];
  return covering.sort(
    (a, b) => coverage(a) - coverage(b) || largest(a) - largest(b) || a.length - b.length,
  )[0];
}

/**
 * One POST. A rejection on the very first request means the board is not served where the config
 * says (422: the tenant is unknown on this host; 403: the career site refuses the public listing).
 * Those are failed runs with a readable message. They never imply closure.
 */
async function postPage(
  ctx: CollectContext,
  key: string,
  url: string,
  body: Json,
  first: boolean,
): Promise<Json> {
  try {
    return (await ctx.http.postJson(url, body)).data;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (first && status === 422)
      throw new Error(
        `Workday ${key} answered HTTP 422 on the first request: the tenant is not served on this params.wd host`,
      );
    if (first && status === 403)
      throw new Error(
        `Workday ${key} answered HTTP 403 (permission denied) on the first request: the career site refuses the public listing`,
      );
    throw error;
  }
}

/**
 * One query slice, paged to its end. `covered` collects every posting this slice (or the slices it split
 * into) listed, whether or not another slice already yielded it.
 *
 * A slice that reports the cap is split by facet right after its first page: the children overlap the
 * remaining 99 pages of the parent, so those are skipped. The parent's own pages are fetched only when
 * the children did not cover at least the first CAP rows, which proves they left something out.
 */
async function* slice(
  source: SourceConfig,
  ctx: CollectContext,
  applied: Applied,
  seen: Set<string>,
  state: State,
  covered: Set<string>,
): AsyncGenerator<RawPosting, number> {
  const { api, tenant, site, wd } = parts(source);
  const root = Object.keys(applied).length === 0;
  let facets: Json = [];
  let total = Number.POSITIVE_INFINITY;
  let split = false;
  const splitBy = async function* (leaves: Leaf[]) {
    split = true;
    // Larger leaves first: when facet values overlap, the union can reach the reported total before
    // every leaf is read, and the remaining leaves can only repeat covered postings. Only a total above CAP is
    // the board's real size; a total of exactly CAP may hide more postings in the unread leaves.
    const ordered = [...leaves].sort((a, b) => b.count - a.count);
    for (const leaf of ordered) {
      const child = new Set<string>();
      yield* slice(source, ctx, { ...applied, [leaf.param]: [leaf.id] }, seen, state, child);
      for (const path of child) covered.add(path);
      if (total > CAP && covered.size >= total) return;
    }
  };
  for (let offset = 0; offset < Math.min(total, CAP); offset += PAGE) {
    const data = await postPage(
      ctx,
      `${tenant}/${site} (${wd})`,
      `${api}/jobs`,
      { appliedFacets: applied, limit: PAGE, offset, searchText: "" },
      root && offset === 0,
    );
    const body = obj(data);
    const page = rows(body.jobPostings, "jobPostings");
    const reportedTotal = body.total;
    if (
      typeof reportedTotal !== "number" ||
      !Number.isSafeInteger(reportedTotal) ||
      reportedTotal < 0
    )
      throw new SchemaError("Workday response without a nonnegative integer total");
    total = offset === 0 ? reportedTotal : Math.max(total, reportedTotal);
    if (offset === 0) facets = body.facets ?? [];
    for (const job of page) {
      const path = str(job.externalPath);
      if (!path) {
        // No id, so no catalog row can exist for it: skipping it cannot close anything. It does not
        // make the listing incomplete; `list` counts it and reports the skipped total once.
        state.unidentified.add(JSON.stringify(job));
        continue;
      }
      covered.add(path);
      if (seen.has(path)) continue;
      seen.add(path);
      yield { id: path, listing: job };
    }
    if (offset === 0 && total >= CAP) {
      const leaves = bestSplit(facets, applied, total);
      if (leaves) {
        yield* splitBy(leaves);
        if (covered.size >= total) return total;
      }
    }
    if (page.length < PAGE) {
      if (offset + page.length < total) {
        state.complete = false;
        ctx.record({
          code: "pagination",
          message: `Workday short page at offset ${offset}: received ${page.length} of ${total} jobs`,
        });
      }
      break;
    }
  }
  if (total < CAP || split) return total;
  // Capped after the first page (the total grew while paging): partition by a facet and recurse.
  const leaves = bestSplit(facets, applied, total);
  if (!leaves) {
    state.complete = false;
    ctx.record({
      code: "pagination",
      message: `Workday slice over ${CAP} jobs cannot be split further`,
    });
    return total;
  }
  yield* splitBy(leaves);
  return total;
}

/** Workday's `jobPostingInfo.remoteType` labels. */
export const WORK_MODES: Readonly<Record<string, WorkMode>> = {
  ...COMMON_WORK_MODES,
};

/** Relative display dates, internal ids/URL slugs, workflow flags and the duplicate country/location labels. */
export const IGNORED_FIELDS = [
  "externalPath",
  "postedOn",
  "hiringOrganization.url",
  "jobPostingInfo.id",
  "jobPostingInfo.postedOn",
  "jobPostingInfo.canApply",
  "jobPostingInfo.posted",
  "jobPostingInfo.includeResumeParsing",
  "jobPostingInfo.jobPostingId",
  "jobPostingInfo.jobPostingSiteId",
  "jobPostingInfo.questionnaireId",
  "jobPostingInfo.country.id",
  "jobPostingInfo.jobRequisitionLocation.descriptor",
  "jobPostingInfo.jobRequisitionLocation.country.id",
  "jobPostingInfo.jobRequisitionLocation.country.descriptor",
  "userAuthenticated",
] as const;

export const workday: Platform = {
  id: "workday",
  version: 6,
  hosts: ["*.myworkdayjobs.com"],
  validate: (source) => void parts(source),

  async *list(source, ctx) {
    const state: State = { complete: true, unidentified: new Set() };
    const seen = new Set<string>();
    const total = yield* slice(source, ctx, {}, seen, state, new Set());
    if (state.unidentified.size > 0)
      ctx.record({
        code: "schema",
        message: `Workday postings without externalPath skipped: ${state.unidentified.size}`,
      });
    // Every row the board reported is either a listed posting or an unidentified row. Only a
    // shortfall beyond both is a real gap.
    const accounted = seen.size + state.unidentified.size;
    if (state.complete && accounted < total) {
      state.complete = false;
      ctx.record({
        code: "pagination",
        message: `Workday listing has ${accounted} jobs, fewer than reported ${total}`,
      });
    }
    return { complete: state.complete, emptyIsAuthoritative: false };
  },

  async detail(source, posting, ctx) {
    if (!posting.id.startsWith("/job/"))
      throw new SchemaError(`Unexpected Workday path: ${posting.id}`);
    try {
      return (await ctx.http.getJson(`${parts(source).api}${posting.id}`)).data;
    } catch (error) {
      // A posting withdrawn after the listing was read answers 404 (S21: "not found: Job_Posting_Anchor_ID=...")
      // (checked live).
      if ((error as { status?: unknown } | null)?.status === 404)
        throw new PostingGone(`Workday posting ${posting.id} is gone (404)`);
      throw error;
    }
  },

  /** "Posted 3 Days Ago" changes daily; every other listing field is stable. */
  fingerprint: (listing) => {
    const { postedOn: _ignored, ...stable } = obj(listing);
    return stable;
  },

  map({ id: postingId, listing, detail }) {
    const info = obj(obj(detail).jobPostingInfo);
    const org = obj(obj(detail).hiringOrganization);
    const l = obj(listing);
    const country = str(obj(info.country).descriptor);
    // The requisition location states an ISO alpha-2 code. It describes the primary place only.
    const alpha2 = str(obj(obj(info.jobRequisitionLocation).country).alpha2Code);
    const extra = arr(info.additionalLocations).map((text) => ({ text, hints: { country } }));
    const detailTitle = str(info.title);
    const listingTitle = str(l.title);
    const detailLocation = str(info.location);
    const listingLocation = str(l.locationsText);
    const remoteType = str(info.remoteType);
    const organization = str(org.name);
    const bulletFields = arr(l.bulletFields).flatMap((entry) => {
      const value = str(entry);
      return value ? [value] : [];
    });
    return {
      postingId,
      title: detailTitle ?? listingTitle ?? "",
      url: str(info.externalUrl),
      applyUrl: str(info.externalUrl),
      description: describe(info.jobDescription),
      locations: locations([
        {
          text: detailLocation ?? listingLocation,
          hints: { country, countryCode: alpha2 },
        },
        ...extra,
      ]),
      workMode: workModeOf(remoteType, WORK_MODES),
      employmentType: str(info.timeType),
      requisitionId: str(info.jobReqId),
      postedAt: str(info.startDate),
      expiresAt: str(info.endDate),
      compensation: [],
      experience: [],
      extras: {
        ...(remoteType ? { remoteType } : {}),
        ...(organization ? { organization } : {}),
        ...(bulletFields.length ? { bulletFields } : {}),
      },
    };
  },
};
