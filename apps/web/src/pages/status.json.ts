import type { APIRoute } from "astro";
import { edgeCache, upstreamFetch } from "@/lib/api";
import { loadSiteStats } from "@/lib/site-stats";
import { statusSummary } from "@/lib/status-summary";

// The status snapshot as JSON for scripts/liveness.ts. It shares the one-hour edge cache with /status, so a daily
// check costs at most one row read (via GET /v1/site-stats over the service binding), and it is refreshed hourly
// rather than the page's 12-hour HTML cache.
export const GET: APIRoute = async () => {
  const stats = await loadSiteStats({
    upstream: upstreamFetch,
    cache: edgeCache(),
  }).catch(() => null);
  if (!stats) {
    return new Response(JSON.stringify({ error: "unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  return new Response(JSON.stringify(statusSummary(stats)), {
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=60, s-maxage=300, stale-while-revalidate=3600",
    },
  });
};
