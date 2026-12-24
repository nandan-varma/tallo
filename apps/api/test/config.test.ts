import { bindings, triggers } from "cf/config";
import { describe, expect, it } from "vitest";
import deployment from "../cloudflare.config.ts";
import { activeCrons, COLLECT_CRON, HOUSEKEEPING_CRON } from "../src/crons.ts";
import config from "../wrangler.json" with { type: "json" };

describe("API Worker configuration", () => {
  it("derives deployment from the same configuration used locally", () => {
    expect(deployment.worker?.name).toBe(config.name);
    expect(deployment.worker?.domains).toEqual(config.routes.map((route) => route.pattern));
    for (const [key, value] of Object.entries(config.vars)) {
      expect(deployment.worker?.env?.[key]).toEqual(bindings.text(value));
    }
    expect(config.triggers.crons).toEqual([COLLECT_CRON, HOUSEKEEPING_CRON]);
    expect(activeCrons(config.triggers.crons, false)).toEqual([HOUSEKEEPING_CRON]);
    expect(activeCrons(config.triggers.crons, true)).toEqual([COLLECT_CRON, HOUSEKEEPING_CRON]);
    // The five-minute collection trigger is deployed only while COLLECT_ENABLED is "1".
    const scheduled = (deployment.worker?.triggers ?? [])
      .filter((trigger) => trigger.type === "scheduled")
      .map((trigger) => trigger.schedule);
    const expected =
      config.vars.COLLECT_ENABLED === "1" ? [COLLECT_CRON, HOUSEKEEPING_CRON] : [HOUSEKEEPING_CRON];
    expect(scheduled).toEqual(expected);
    for (const schedule of expected) {
      expect(deployment.worker?.triggers).toContainEqual(triggers.scheduled({ schedule }));
    }
  });

  it("keeps automated collection off and the API host isolated", () => {
    expect(config.vars.COLLECT_ENABLED).toBe("0");
    expect(config.vars.READS_BLOCKED_HOST).toBe("tallo-api.nandan.fyi");
    expect(config.routes.map((route) => route.pattern)).toContain(config.vars.READS_BLOCKED_HOST);
  });

  it("persists only warn/error logs: invocation logs are off", () => {
    expect(config.observability.logs.invocation_logs).toBe(false);
    expect(deployment.worker?.observability).toEqual({
      logs: { enabled: true, invocationLogs: false },
    });
  });
});

it("derives database, bucket, queue and durable-object bindings from the canonical config", () => {
  const worker = deployment.worker!;
  const db = config.d1_databases[0]!;
  const bucket = config.r2_buckets[0]!;
  const producer = config.queues.producers[0]!;
  const consumer = config.queues.consumers[0]!;
  const gate = config.durable_objects.bindings[0]!;
  expect(worker.env?.[db.binding]).toEqual(
    bindings.d1({ name: db.database_name, id: db.database_id }),
  );
  expect(worker.env?.[bucket.binding]).toEqual(bindings.r2({ name: bucket.bucket_name }));
  expect(worker.env?.[producer.binding]).toEqual(bindings.queue({ name: producer.queue }));
  expect(worker.env?.[gate.name]).toEqual(
    bindings.durableObject({ worker: config.name, exportName: gate.class_name }),
  );
  expect(worker.triggers).toContainEqual(
    triggers.queue({
      name: consumer.queue,
      deadLetterQueue: consumer.dead_letter_queue,
      maxBatchSize: consumer.max_batch_size,
      maxBatchTimeout: consumer.max_batch_timeout,
      maxConcurrency: consumer.max_concurrency,
      maxRetries: consumer.max_retries,
    }),
  );
});
