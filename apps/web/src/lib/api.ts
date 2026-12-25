import { env } from "cloudflare:workers";
import {
  encodeCursor,
  publicErrorSchema,
  publicSearchPageSchema,
  type SearchPage,
  type SearchSpec,
} from "@tallo/contracts";
import { answer, type EdgeCache, normalizedPathAndQuery, type PublicDeps } from "@/lib/public";

/**
 * One request to the internal API: the service binding in production, `API_URL` in local dev. The API's public reads
 * need no token.
 */
export function upstreamFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return env.API
    ? env.API.fetch(new Request(`https://api.internal${path}`, init))
    : fetch(`${env.API_URL}${path}`, init);
}

/** The Workers edge cache. Typed by hand: the DOM typings have no `caches.default`. */
export const edgeCache = (): EdgeCache | undefined =>
  typeof caches === "undefined" ? undefined : (caches as unknown as { default: EdgeCache }).default;

/** The deps of the public proxy and of the search page, bound to this Worker's env. The per-request log line is off:
 * only warnings and errors are stored in Workers Logs (see the Worker's observability settings). */
export function publicDeps(): PublicDeps {
  return {
    upstream: upstreamFetch,
    cache: edgeCache(),
    limiter: env.PUBLIC_LIMIT,
    heavyLimiter: env.PUBLIC_HEAVY_LIMIT,
    burstLimiter: env.PUBLIC_BURST_LIMIT,
  };
}

export const PAGE_SIZE = 20;

const LIST_PARAMS = ["title", "company", "location", "country"] as const;

/**
 * The `/v1/search?...` path and query for one page of a spec's results. The cursor is bound to the values the API
 * receives: the proxy's normalized query (lowercased words, sorted, no repeats), not the spec as typed.
 */
export function searchPath(spec: SearchSpec, offset: number): string {
  const sort = spec.sort ?? ("relevance" as const);
  const typed = new URLSearchParams();
  const lists = {
    title: spec.queries,
    company: spec.companies ?? [],
    location: spec.locations ?? [],
    // The API caps country codes at 8.
    country: (spec.countries ?? []).slice(0, 8),
  };
  for (const name of LIST_PARAMS) for (const value of lists[name]) typed.append(name, value);
  if (spec.postedWithin !== undefined) typed.set("postedWithin", String(spec.postedWithin));
  if (sort !== "relevance") typed.set("sort", sort);
  typed.set("limit", String(PAGE_SIZE));
  const path = normalizedPathAndQuery(new URL(`/v1/search?${typed}`, "https://tallo.invalid"));
  if (offset === 0) return path;
  const sent = new URL(path, "https://tallo.invalid").searchParams;
  const query = {
    title: sent.getAll("title"),
    company: sent.getAll("company"),
    location: sent.getAll("location"),
    country: sent.getAll("country"),
    postedWithin: spec.postedWithin,
    sort,
  };
  return `${path}&cursor=${encodeURIComponent(encodeCursor(query, offset))}`;
}

/** A search the API answered with an error: `status` is its HTTP status, `message` its public explanation. */
export class SearchFailed extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * One page of results for a search, through the same public answer everyone gets (edge cache included). The page's
 * cursor is built from the same title, company, location, country, date window and sort values the API checks it
 * against.
 */
export async function runSearch(
  spec: SearchSpec,
  offset: number,
  deps: PublicDeps = publicDeps(),
): Promise<SearchPage> {
  const response = await answer(searchPath(spec, offset), deps);
  if (!response.ok) {
    const body = publicErrorSchema.safeParse(await response.json().catch(() => null));
    throw new SearchFailed(
      response.status,
      body.success ? body.data.error.message : `API ${response.status} for /v1/search`,
    );
  }
  const page = publicSearchPageSchema.parse(await response.json());
  return {
    hits: page.results,
    nextOffset: page.next === null ? null : offset + page.results.length,
    count: page.count,
    hasMore: page.hasMore,
    capped: page.capped,
    expanded: { locations: page.expandedLocations, remote: page.remote },
    excludedNoCountry: page.excludedNoCountry,
    asOf: page.asOf,
  };
}
