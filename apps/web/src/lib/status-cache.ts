import { PUBLIC_ORIGIN } from "@tallo/contracts";
import type { EdgeCache } from "@/lib/public";

/** The public status page path whose rendered HTML is kept at the edge. */
export const STATUS_PATH = "/status";

/** How long the edge keeps the rendered page. The snapshot behind it changes every 4 hours; the page shows its as-of time. */
export const STATUS_HTML_TTL_SECONDS = 12 * 3600;

/** Browsers keep the page for a minute; the edge keeps it half a day and may revalidate it for a day. */
export const STATUS_PAGE_CACHE_CONTROL = `public, max-age=60, s-maxage=${STATUS_HTML_TTL_SECONDS}, stale-while-revalidate=86400`;

/** A new build gets a new cache key, so it never serves old HTML that links to removed hashed assets. */
const BUILD = typeof __STATUS_BUILD__ === "string" ? __STATUS_BUILD__ : "dev";
const KEY = `${PUBLIC_ORIGIN}/__status-page/${BUILD}`;

function visitorResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", STATUS_PAGE_CACHE_CONTROL);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Serves the status page from the edge cache when it is there, so a hit costs one Worker request and no API or D1
 * work. A miss renders the page and stores the HTML; an unavailable page (no-store) is never stored.
 */
export async function serveStatusPage(
  cache: EdgeCache | undefined,
  next: () => Promise<Response>,
): Promise<Response> {
  if (!cache) return next();
  const request = new Request(KEY);
  const hit = await cache.match(request).catch((error: unknown) => {
    console.error("status cache read failed", error);
    return undefined;
  });
  if (hit) return visitorResponse(hit);
  const response = await next();
  if (response.ok && response.headers.get("cache-control")?.startsWith("public")) {
    const clone = response.clone();
    const headers = new Headers(clone.headers);
    headers.set("cache-control", `public, max-age=${STATUS_HTML_TTL_SECONDS}`);
    const stored = new Response(clone.body, {
      status: clone.status,
      statusText: clone.statusText,
      headers,
    });
    await cache
      .put(request, stored)
      .catch((error: unknown) => console.error("status cache write failed", error));
  }
  return response;
}
