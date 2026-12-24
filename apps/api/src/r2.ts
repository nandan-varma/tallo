import type { R2Bucket } from "@cloudflare/workers-types";
import type { BlobStore } from "@tallo/db";

/** The R2 binding as the `BlobStore` maintenance and ingest code expect. */
export const r2 = (bucket: R2Bucket): BlobStore => ({
  has: async (key) => (await bucket.head(key)) !== null,
  put: async (key, bytes) => void (await bucket.put(key, bytes)),
  get: async (key) => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  },
  delete: (key) => bucket.delete(key),
  deleteMany: async (keys) => {
    for (let i = 0; i < keys.length; i += 1000) {
      const part = keys.slice(i, i + 1000);
      if (part.length > 0) await bucket.delete(part);
    }
  },
  list: async ({ prefix, cursor, limit } = {}) => {
    const listed = await bucket.list({
      ...(prefix ? { prefix } : {}),
      ...(cursor ? { cursor } : {}),
      ...(limit ? { limit } : {}),
    });
    return {
      objects: listed.objects.map((o) => ({
        key: o.key,
        uploaded: Math.floor(o.uploaded.getTime() / 1000),
        size: o.size,
      })),
      cursor: listed.truncated ? (listed.cursor ?? null) : null,
      truncated: listed.truncated,
    };
  },
});
