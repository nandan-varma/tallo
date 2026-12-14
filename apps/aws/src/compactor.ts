import { decodeNdjson, parseLandingKey, rawKey } from "./landing.ts";
import type { Logger } from "./logger.ts";
import type { ObjectStore } from "./object-store.ts";
import { readParquet, writeParquet } from "./parquet.ts";
import type { Dataset, Row } from "./schema.ts";

export interface CompactorRuntime {
  objects: ObjectStore;
  landingPrefix: string;
  rawPrefix: string;
  log: Logger;
}

export interface CompactionSummary {
  groups: number;
  filesWritten: number;
  rowsWritten: number;
  landingDeleted: number;
}

function dedupeKey(dataset: Dataset, row: Row): string {
  if (dataset === "postings") {
    return `${row.source_id}|${row.posting_id}|${row.collected_at}|${row.source_hash}`;
  }
  if (dataset === "observations") {
    return `${row.run_id}|${row.source_id}|${row.posting_id}`;
  }
  return String(row.run_id);
}

function dedupeRows(dataset: Dataset, rows: Row[]): Row[] {
  const map = new Map<string, Row>();
  for (const row of rows) map.set(dedupeKey(dataset, row), row);
  return [...map.values()];
}

/**
 * Merge every pending landing group (dataset, platform, date) into one compacted Parquet object
 * under raw/<dataset>/platform=.../date=.../part-00000.parquet and delete the processed landing keys.
 * Safe to re-run: duplicates from a crash between write and delete are deduped on the next pass.
 */
export async function runCompaction(runtime: CompactorRuntime): Promise<CompactionSummary> {
  const landingPrefix = runtime.landingPrefix.replace(/\/$/, "");
  const rawPrefix = runtime.rawPrefix.replace(/\/$/, "");
  const keys = await runtime.objects.list(`${landingPrefix}/`);
  const groups = new Map<
    string,
    { date: string; platform: string; dataset: Dataset; keys: string[] }
  >();
  for (const key of keys) {
    const parsed = parseLandingKey(key);
    if (!parsed) {
      runtime.log.warn({ key }, "ignoring unrecognized landing key");
      continue;
    }
    const groupKey = `${parsed.date}|${parsed.platform}|${parsed.dataset}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { ...parsed, keys: [] };
      groups.set(groupKey, group);
    }
    group.keys.push(key);
  }

  const summary: CompactionSummary = {
    groups: groups.size,
    filesWritten: 0,
    rowsWritten: 0,
    landingDeleted: 0,
  };
  for (const groupKey of [...groups.keys()].sort()) {
    const group = groups.get(groupKey)!;
    const target = rawKey(rawPrefix, group.dataset, group.platform, group.date);
    const existing = await runtime.objects.get(target);
    const rows: Row[] = existing ? await readParquet(group.dataset, existing) : [];
    const processed: string[] = [];
    group.keys.sort();
    for (const key of group.keys) {
      const bytes = await runtime.objects.get(key);
      if (!bytes) continue;
      rows.push(...decodeNdjson(group.dataset, bytes));
      processed.push(key);
    }
    const merged = dedupeRows(group.dataset, rows);
    if (merged.length === 0) {
      if (processed.length > 0) {
        await runtime.objects.delete(processed);
        summary.landingDeleted += processed.length;
      }
      continue;
    }
    const parquet = writeParquet(group.dataset, merged);
    await runtime.objects.put(target, parquet, "application/octet-stream");
    summary.filesWritten++;
    summary.rowsWritten += merged.length;
    if (processed.length > 0) {
      await runtime.objects.delete(processed);
      summary.landingDeleted += processed.length;
    }
    runtime.log.info(
      {
        dataset: group.dataset,
        platform: group.platform,
        date: group.date,
        rows: merged.length,
        landing_files: processed.length,
      },
      "compacted",
    );
  }
  runtime.log.info(summary, "compaction complete");
  return summary;
}

// --- Lambda entry point -------------------------------------------------------

let cachedRuntime: Promise<CompactorRuntime> | undefined;

async function productionRuntime(): Promise<CompactorRuntime> {
  if (!cachedRuntime) {
    cachedRuntime = (async () => {
      const { SSMClient } = await import("@aws-sdk/client-ssm");
      const { loadR2Credentials, r2Client, requireEnv } = await import("./config.ts");
      const { R2ObjectStore } = await import("./object-store.ts");
      const { jsonLogger } = await import("./logger.ts");
      const ssm = new SSMClient({});
      const bucket = requireEnv("R2_BUCKET");
      const credentials = await loadR2Credentials(ssm, {
        R2_ACCOUNT_ID_PARAM: requireEnv("R2_ACCOUNT_ID_PARAM"),
        R2_ACCESS_KEY_PARAM: requireEnv("R2_ACCESS_KEY_PARAM"),
        R2_SECRET_KEY_PARAM: requireEnv("R2_SECRET_KEY_PARAM"),
        R2_BUCKET: bucket,
      });
      return {
        objects: new R2ObjectStore(r2Client(credentials), bucket),
        landingPrefix: process.env.LANDING_PREFIX ?? "landing",
        rawPrefix: process.env.LAKE_PREFIX ?? "raw",
        log: jsonLogger("compactor"),
      };
    })();
    cachedRuntime.catch(() => {
      cachedRuntime = undefined;
    });
  }
  return cachedRuntime;
}

export async function handler(event: unknown = {}): Promise<CompactionSummary> {
  void event;
  return runCompaction(await productionRuntime());
}
