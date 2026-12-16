import { gunzipSync, gzipSync } from "node:zlib";
import type { ObjectStore } from "./object-store.ts";
import { type Dataset, normalizeRow, type Row } from "./schema.ts";

export interface LandingLocation {
  date: string;
  platform: string;
  dataset: Dataset;
}

const DATASETS: Dataset[] = ["postings", "observations", "runs"];

export function landingKey(
  prefix: string,
  date: string,
  platform: string,
  dataset: Dataset,
  name: string,
): string {
  return `${prefix}/date=${date}/platform=${platform}/${dataset}/${name}.ndjson.gz`;
}

export function rawKey(prefix: string, dataset: Dataset, platform: string, date: string): string {
  return `${prefix}/${dataset}/platform=${platform}/date=${date}/part-00000.parquet`;
}

export function parseLandingKey(key: string): LandingLocation | null {
  const match = /date=(\d{4}-\d{2}-\d{2})\/platform=([^/]+)\/(postings|observations|runs)\//.exec(
    key,
  );
  if (!match?.[1] || !match[2] || !match[3]) return null;
  if (!DATASETS.includes(match[3] as Dataset)) return null;
  return { date: match[1], platform: match[2], dataset: match[3] as Dataset };
}

export function encodeNdjson(dataset: Dataset, rows: Row[]): Uint8Array {
  const lines = rows.map((row) => JSON.stringify(normalizeRow(dataset, row)));
  return new Uint8Array(gzipSync(Buffer.from(`${lines.join("\n")}\n`, "utf8")));
}

export function decodeNdjson(dataset: Dataset, bytes: Uint8Array): Row[] {
  const text = gunzipSync(bytes).toString("utf8").trim();
  if (!text) return [];
  return text.split("\n").map((line) => normalizeRow(dataset, JSON.parse(line) as Row));
}

export async function writeLanding(
  objects: ObjectStore,
  prefix: string,
  date: string,
  platform: string,
  dataset: Dataset,
  name: string,
  rows: Row[],
): Promise<string | null> {
  if (rows.length === 0) return null;
  const key = landingKey(prefix, date, platform, dataset, name);
  await objects.put(key, encodeNdjson(dataset, rows), "application/gzip");
  return key;
}
