import { zValidator } from "@hono/zod-validator";
import { GunzipLimitError, gunzip, sha256 } from "@tallo/catalog";
import {
  blobCheckSchema,
  createRunSchema,
  diffOrFinishSchema,
  diffSchema,
  finalizeSchema,
  jdBatchSchema,
  jobsBatchSchema,
} from "@tallo/contracts";
import {
  applyJobs,
  type BlobStore,
  type Db,
  diff,
  diffOrFinish,
  finalize,
  jdKey,
  listRuns,
  listSources,
  rebuildDuplicates,
  runsSearchSchema,
  schema,
  startRun,
  storeRawPack,
} from "@tallo/db";
import { eq } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";

const MAX_BLOB_BYTES = 25 * 1024 * 1024;
/**
 * A batch upload's body, and the most its descriptions may inflate to together. The runner sends at most 2 MB of
 * gzip a batch (about 2.7 MB as base64); larger descriptions go one at a time through the PUT route.
 */
const MAX_BATCH_BODY_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_INFLATED_BYTES = MAX_BLOB_BYTES;
const hash = z.string().regex(/^[0-9a-f]{64}$/);

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
}

/**
 * Whether `gz` inflates, within `limit` bytes, to text whose sha256 is `expected`, and how many bytes it inflated
 * to either way (a batch charges every blob it inflated, matched or not). The text is inflated only up to the limit:
 * a small gzip can inflate to far more.
 */
async function verifyJd(
  gz: Uint8Array,
  expected: string,
  limit = MAX_BLOB_BYTES,
): Promise<{ inflated: number; error?: { message: string; status: 400 | 413 } }> {
  let text: Uint8Array | null;
  try {
    text = await gunzip(gz, limit);
  } catch (error) {
    if (error instanceof GunzipLimitError)
      return { inflated: limit, error: { message: "Too large", status: 413 } };
    text = null;
  }
  if (!text || (await sha256(text)) !== expected)
    return { inflated: text?.byteLength ?? 0, error: { message: "Hash mismatch", status: 400 } };
  return { inflated: text.byteLength };
}

/**
 * The request body as bytes, or null when it is over `max`. A declared length is refused before anything is read;
 * an undeclared one is counted as it streams in, and the stream is cancelled at the first byte past the limit.
 */
async function bodyBytes(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer());
}

/**
 * Sources and runs (read by the runner and the operator), plus the runner's ingest writes. Every route needs the
 * ingest token: none of this is public.
 */
export function ingestRoutes({
  db,
  blobs,
  write,
  adminWrite,
}: {
  db: Db;
  blobs: BlobStore;
  write: MiddlewareHandler;
  adminWrite: MiddlewareHandler;
}) {
  const routes = new Hono();

  routes.get("/v1/sources", write, async (c) => c.json(await listSources(db)));

  routes.get("/v1/runs", write, zValidator("query", runsSearchSchema), async (c) => {
    c.header("cache-control", "private, max-age=30");
    return c.json(await listRuns(db, c.req.valid("query")));
  });

  routes.post("/v1/runs", write, zValidator("json", createRunSchema), async (c) => {
    const { validator } = await startRun(db, c.req.valid("json"));
    return c.json({ runId: c.req.valid("json").runId, validator }, 201);
  });

  routes.post("/v1/runs/:id/diff", write, zValidator("json", diffSchema), async (c) =>
    c.json({ changed: await diff(db, c.req.param("id"), c.req.valid("json").postings) }),
  );

  /** `diff`, plus the finalize when nothing changed: one call for an unchanged board. */
  routes.post(
    "/v1/runs/:id/diff-or-finish",
    write,
    zValidator("json", diffOrFinishSchema),
    async (c) => {
      const { postings, finish } = c.req.valid("json");
      return c.json(await diffOrFinish(db, c.req.param("id"), postings, finish));
    },
  );

  routes.post("/v1/blobs/check", write, zValidator("json", blobCheckSchema), async (c) => {
    const missing = (
      await Promise.all(
        c.req.valid("json").hashes.map(async (h) => ((await blobs.has(jdKey(h))) ? null : h)),
      )
    ).filter(Boolean);
    return c.json({ missing });
  });

  /** Description blobs are addressed by the sha256 of their text; the address is verified. */
  routes.put("/v1/blobs/jd/:hash", write, zValidator("param", z.object({ hash })), async (c) => {
    const bytes = await bodyBytes(c.req.raw, MAX_BLOB_BYTES);
    if (!bytes) return c.json({ error: "Too large" }, 413);
    const { error } = await verifyJd(bytes, c.req.valid("param").hash);
    if (error) return c.json({ error: error.message }, error.status);
    await blobs.put(jdKey(c.req.valid("param").hash), bytes);
    return c.body(null, 204);
  });

  /**
   * Up to JD_BATCH_MAX descriptions in one request. Each is verified like a PUT, one at a time (its text is dropped
   * before the next is inflated), and the batch together may inflate to at most MAX_BATCH_INFLATED_BYTES; past that
   * the whole request is refused with 413 and nothing is stored. A description whose address does not match its text
   * is not stored and is named in `rejected`; the rest of the batch is stored.
   */
  routes.post("/v1/blobs/jd", write, async (c) => {
    const bytes = await bodyBytes(c.req.raw, MAX_BATCH_BODY_BYTES);
    if (!bytes) return c.json({ error: "Too large" }, 413);
    let parsed: ReturnType<typeof jdBatchSchema.safeParse>;
    try {
      parsed = jdBatchSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    const accepted: { hash: string; gz: Uint8Array }[] = [];
    const rejected: { hash: string; error: string }[] = [];
    let budget = MAX_BATCH_INFLATED_BYTES;
    for (const blob of parsed.data.blobs) {
      const gz = fromBase64(blob.gz);
      const { inflated, error } = await verifyJd(gz, blob.hash, budget);
      budget -= inflated;
      if (error?.status === 413) return c.json({ error: "Too large" }, 413);
      if (error) rejected.push({ hash: blob.hash, error: error.message });
      else accepted.push({ hash: blob.hash, gz });
    }
    await Promise.all(accepted.map((item) => blobs.put(jdKey(item.hash), item.gz)));
    return c.json({ stored: accepted.length, rejected });
  });

  routes.post("/v1/runs/:id/jobs", write, zValidator("json", jobsBatchSchema), async (c) => {
    const { jobs, uploaded } = c.req.valid("json");
    return c.json(
      await applyJobs(
        db,
        blobs,
        c.req.param("id"),
        jobs,
        undefined,
        uploaded === undefined ? undefined : { uploaded },
      ),
    );
  });

  /** Raw source payloads for the run (changed postings), kept for replay and debugging. */
  routes.put("/v1/runs/:id/raw", write, async (c) => {
    const run = (
      await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, c.req.param("id")))
        .limit(1)
    )[0];
    if (!run) return c.json({ error: "Unknown run" }, 404);
    // A raw pack belongs to a run that is still collecting. A finished run's pack would never be pruned as its own.
    if (run.status !== "running") {
      // A retry after the run finished (the response to the first upload was lost) gets the pack it already stored.
      if (run.rawKey !== null && run.rawUploaded === 1) return c.json({ key: run.rawKey });
      return c.json({ error: "Run is not running" }, 409);
    }
    const bytes = await bodyBytes(c.req.raw, MAX_BLOB_BYTES);
    if (!bytes) return c.json({ error: "Too large" }, 413);
    const key = await storeRawPack(db, blobs, run.id, bytes);
    return c.json({ key });
  });

  routes.post("/v1/runs/:id/finalize", write, zValidator("json", finalizeSchema), async (c) =>
    c.json(await finalize(db, c.req.param("id"), c.req.valid("json"))),
  );

  /**
   * Regroups duplicates now (`full` walks every key; the cron does the incremental pass). Call with
   * `after=<next>` until `next` is null.
   */
  routes.post(
    "/v1/admin/dedupe",
    adminWrite,
    zValidator(
      "query",
      z.object({
        full: z
          .enum(["true", "false"])
          .transform((v) => v === "true")
          .optional(),
        after: z.string().max(8192).optional(),
        limit: z.coerce.number().int().min(1).max(5000).optional(),
      }),
    ),
    async (c) => {
      const { full, after, limit } = c.req.valid("query");
      return c.json(await rebuildDuplicates(db, undefined, { full, after, limit }));
    },
  );

  return routes;
}
