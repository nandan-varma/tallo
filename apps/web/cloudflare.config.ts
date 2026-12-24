import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "tallo-web",
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: { logs: { enabled: true, invocationLogs: false } },
    domains: ["tallo.nandan.fyi"],
    env: {
      API: bindings.worker({ worker: "tallo-api" }),
      // Per-address budget for the public API and the search page (see lib/public.ts). Counters are per Cloudflare
      // location, so the global ceiling is higher than this number. namespace is ours: no other limiter may share it.
      PUBLIC_LIMIT: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 60, period: 60 },
      }),
      // Fresh wide searches (4+ titles, 3+ companies): see isHeavySearch in packages/contracts.
      PUBLIC_HEAVY_LIMIT: bindings.rateLimit({
        namespace: "1002",
        simple: { limit: 10, period: 60 },
      }),
      // Bursts of searches (any /v1/search, cached or not): see PUBLIC_SEARCH_BURST_LIMIT in packages/contracts.
      PUBLIC_BURST_LIMIT: bindings.rateLimit({
        namespace: "1003",
        simple: { limit: 10, period: 10 },
      }),
    },
  },
});
