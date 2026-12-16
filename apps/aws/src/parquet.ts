import { type AsyncBuffer, parquetReadObjects } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";
import { DATASET_COLUMNS, type Dataset, normalizeRow, type Row } from "./schema.ts";

function bufferOf(bytes: Uint8Array): AsyncBuffer {
  return {
    byteLength: bytes.byteLength,
    slice(start: number, end?: number): ArrayBuffer {
      const stop = end ?? bytes.byteLength;
      return bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + stop) as ArrayBuffer;
    },
  };
}

export function writeParquet(dataset: Dataset, rows: Row[]): Uint8Array {
  if (rows.length === 0) throw new Error(`No rows to write for ${dataset}`);
  const normalized = rows.map((row) => normalizeRow(dataset, row));
  const columnData = DATASET_COLUMNS[dataset].map((column) => ({
    name: column.name,
    type: column.type,
    data: normalized.map((row) => {
      const value = row[column.name];
      if (column.type === "INT64") {
        return value === null || value === undefined ? null : BigInt(Math.trunc(Number(value)));
      }
      return value;
    }),
  }));
  const buffer = parquetWriteBuffer({ columnData });
  return new Uint8Array(buffer);
}

export async function readParquet(dataset: Dataset, bytes: Uint8Array): Promise<Row[]> {
  const rows = (await parquetReadObjects({
    file: bufferOf(bytes),
    rowFormat: "object",
  })) as Row[];
  return rows.map((row) => normalizeRow(dataset, row));
}
