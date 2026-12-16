import type { BasicType } from "hyparquet-writer";

export type Dataset = "postings" | "observations" | "runs";

export interface ColumnDef {
  name: string;
  type: BasicType;
}

const str = (name: string): ColumnDef => ({ name, type: "STRING" });
const i64 = (name: string): ColumnDef => ({ name, type: "INT64" });
const bool = (name: string): ColumnDef => ({ name, type: "BOOLEAN" });

export const DATASET_COLUMNS: Record<Dataset, ColumnDef[]> = {
  postings: [
    str("platform"),
    str("date"),
    str("source_id"),
    str("source_key"),
    str("company"),
    str("posting_id"),
    str("run_id"),
    i64("collected_at"),
    str("source_hash"),
    str("dedupe_key"),
    str("jd_hash"),
    str("title"),
    str("url"),
    str("apply_url"),
    str("location_text"),
    str("city"),
    str("region"),
    str("country_code"),
    str("work_mode"),
    str("department"),
    str("team"),
    str("employment_type"),
    str("requisition_id"),
    i64("posted_at"),
    i64("source_updated_at"),
    i64("expires_at"),
    str("excerpt"),
    i64("jd_bytes"),
    str("facts_json"),
    str("raw_posting_json"),
  ],
  observations: [
    str("platform"),
    str("date"),
    str("source_id"),
    str("posting_id"),
    str("source_hash"),
    str("run_id"),
    i64("observed_at"),
  ],
  runs: [
    str("platform"),
    str("date"),
    str("source_id"),
    str("company"),
    str("run_id"),
    i64("started_at"),
    i64("finished_at"),
    i64("duration_ms"),
    str("outcome"),
    bool("listing_complete"),
    bool("details_complete"),
    bool("not_modified"),
    bool("board_not_found"),
    i64("requests"),
    i64("listed"),
    i64("changed"),
    i64("closed"),
    i64("reopened"),
    str("issues_json"),
  ],
};

export type Row = Record<string, unknown>;

/** Coerce one row to the dataset's schema and JS types (hyparquet reads INT64 as bigint). */
export function normalizeRow(dataset: Dataset, row: Row): Row {
  const out: Row = {};
  for (const column of DATASET_COLUMNS[dataset]) {
    const value = row[column.name];
    if (value === undefined || value === null) {
      out[column.name] = null;
    } else if (column.type === "INT64") {
      const n = typeof value === "bigint" ? Number(value) : Number(value);
      out[column.name] = Number.isFinite(n) ? Math.trunc(n) : null;
    } else if (column.type === "BOOLEAN") {
      out[column.name] = value === true || value === "true" || value === 1 || value === "1";
    } else {
      out[column.name] = String(value);
    }
  }
  return out;
}

export const POSTINGS_COLUMNS = DATASET_COLUMNS.postings;
