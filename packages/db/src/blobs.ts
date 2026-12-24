/** Content-addressed object storage. R2 in production, memory in tests. */
export interface BlobObject {
  key: string;
  /** Epoch seconds when the object was uploaded. */
  uploaded: number;
  size: number;
}

export interface BlobList {
  objects: BlobObject[];
  /** Opaque token for the next page while `truncated`; null at the end. */
  cursor: string | null;
  truncated: boolean;
}

export interface BlobStore {
  has(key: string): Promise<boolean>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** Delete up to 1,000 keys per call (R2 binding rule). */
  deleteMany(keys: string[]): Promise<void>;
  /** One R2 list page (at most 1,000 objects). */
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<BlobList>;
}

export const jdKey = (hash: string): string => `jd/${hash}`;
export const rawKey = (sourceId: string, runId: string): string =>
  `raw/${sourceId}/${runId}.ndjson.gz`;
export const SCRATCH_PREFIX = "work/";

/**
 * Memory stand-in. `clock` (seconds) stamps uploads so tests can age objects; x-default is the wall clock.
 */
export function memoryBlobs(clock: () => number = () => Math.floor(Date.now() / 1000)) {
  const map = new Map<string, { bytes: Uint8Array; uploaded: number }>();
  return {
    has: async (key: string) => map.has(key),
    put: async (key: string, bytes: Uint8Array) => void map.set(key, { bytes, uploaded: clock() }),
    get: async (key: string) => map.get(key)?.bytes ?? null,
    delete: async (key: string) => void map.delete(key),
    deleteMany: async (keys: string[]) => {
      for (const key of keys) map.delete(key);
    },
    list: async ({
      prefix,
      cursor,
      limit = 1000,
    }: {
      prefix?: string;
      cursor?: string;
      limit?: number;
    } = {}): Promise<BlobList> => {
      const keys = [...map.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .filter((k) => !cursor || k > cursor)
        .sort();
      const page = keys.slice(0, Math.min(limit, 1000));
      const truncated = keys.length > page.length;
      return {
        objects: page.map((key) => {
          const entry = map.get(key)!;
          return { key, uploaded: entry.uploaded, size: entry.bytes.byteLength };
        }),
        cursor: truncated ? (page.at(-1) ?? null) : null,
        truncated,
      };
    },
    keys: () => [...map.keys()],
  };
}
