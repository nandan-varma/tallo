import { bindings, exports, triggers } from "cf/config";
import { describe, expect, it } from "vitest";
import deployment from "../cloudflare.config.ts";
import { HOUSEKEEPING_CRON } from "../src/crons.ts";
import config from "../wrangler.json" with { type: "json" };

describe("API Worker configuration", () => {
  it("derives deployment from the same configuration used locally", () => {
    expect(deployment.worker?.name).toBe(config.name);
    expect(deployment.worker?.domains).toEqual(config.routes.map((route) => route.pattern));
    for (const [key, value] of Object.entries(config.vars)) {
      expect(deployment.worker?.env?.[key]).toEqual(bindings.text(value));
    }
  });

  it("runs only the hourly housekeeping cron: no collector, queue or durable object", () => {
    expect(config.triggers.crons).toEqual([HOUSEKEEPING_CRON]);
    expect(deployment.worker?.triggers).toEqual([
      triggers.scheduled({ schedule: HOUSEKEEPING_CRON }),
    ]);
    expect(deployment.worker?.exports).toEqual({
      HostGate: exports.durableObject({ state: "deleted" }),
    });
    expect(Object.keys(deployment.worker?.env ?? {}).sort()).toEqual(
      ["BLOBS", "DB", ...Object.keys(config.vars)].sort(),
    );
  });

  it("keeps the API host isolated", () => {
    expect(config.vars.READS_BLOCKED_HOST).toBe("tallo-api.nandan.fyi");
    expect(config.routes.map((route) => route.pattern)).toContain(config.vars.READS_BLOCKED_HOST);
  });

  it("persists only warn/error logs: invocation logs are off", () => {
    expect(config.observability.logs.invocation_logs).toBe(false);
    expect(deployment.worker?.observability).toEqual({
      logs: { enabled: true, invocationLogs: false },
    });
  });

  it("derives the database and bucket bindings from the canonical config", () => {
    const db = config.d1_databases[0]!;
    const bucket = config.r2_buckets[0]!;
    expect(deployment.worker?.env?.[db.binding]).toEqual(
      bindings.d1({ name: db.database_name, id: db.database_id }),
    );
    expect(deployment.worker?.env?.[bucket.binding]).toEqual(
      bindings.r2({ name: bucket.bucket_name }),
    );
  });
});
