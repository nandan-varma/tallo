import { bindings, defineConfig, exports, triggers } from "cf/config";
import config from "./wrangler.json" with { type: "json" };

// Wrangler is the single configuration source; cf owns this Worker's deployment.
const db = config.d1_databases[0]!;
const blobs = config.r2_buckets[0]!;

export default defineConfig({
  worker: {
    name: config.name,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    entrypoint: config.main,
    observability: {
      logs: {
        enabled: config.observability.logs.enabled,
        invocationLogs: config.observability.logs.invocation_logs,
      },
    },
    limits: { cpuMs: config.limits.cpu_ms },
    // Smart Placement: the API makes several D1 round trips a request, so it runs near the database; the web Worker
    // stays at the edge with the cache and reaches it by service binding.
    placement: { mode: config.placement.mode as "smart" },
    domains: config.routes.map((route) => route.pattern),
    triggers: config.triggers.crons.map((schedule) => triggers.scheduled({ schedule })),
    // Tombstone for the removed cloud collector's host gate: deploying it retires the namespace. Drop it after the
    // first deploy that carries it.
    exports: { HostGate: exports.durableObject({ state: "deleted" }) },
    env: {
      ...Object.fromEntries(
        Object.entries(config.vars).map(([key, value]) => [key, bindings.text(value)]),
      ),
      [db.binding]: bindings.d1({ name: db.database_name, id: db.database_id }),
      [blobs.binding]: bindings.r2({ name: blobs.bucket_name }),
    },
  },
});
