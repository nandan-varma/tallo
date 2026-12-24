import { expect, it, vi } from "vitest";
import { API_REQUESTS_PER_SECOND, createApi, jdBatcher, pacedFetch } from "../src/api.ts";

it("posts an explicit retirement request and returns the audit result", async () => {
  const seen: { path: string; body: unknown }[] = [];
  const fakeFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = input instanceof Request ? await input.json() : JSON.parse(String(init?.body));
    seen.push({ path: url.pathname, body });
    return Response.json({
      sources: ["greenhouse:old"],
      jobs: 3,
      rawKeys: ["raw/greenhouse:old/run-1.ndjson.gz"],
      orphanJdHashes: ["a".repeat(64)],
      dryRun: true,
    });
  });
  const result = await createApi("https://api.test", "t", fakeFetch).retireSources(
    ["greenhouse:old"],
    true,
  );
  expect(seen).toEqual([
    {
      path: "/v1/admin/sources/retire",
      body: { sources: ["greenhouse:old"], dryRun: true },
    },
  ]);
  expect(result).toEqual({
    sources: ["greenhouse:old"],
    jobs: 3,
    rawKeys: ["raw/greenhouse:old/run-1.ndjson.gz"],
    orphanJdHashes: ["a".repeat(64)],
    dryRun: true,
  });
});

it("paces API requests under the zone's cost backstop (120 in 10 s per IP)", async () => {
  vi.useFakeTimers();
  try {
    const sent: number[] = [];
    const base = vi.fn<typeof fetch>(async () => {
      sent.push(Date.now());
      return new Response("ok");
    });
    const paced = pacedFetch(base);
    const all = Promise.all(Array.from({ length: 150 }, () => paced("https://api.test/x")));
    await vi.advanceTimersByTimeAsync(0);
    expect(base).toHaveBeenCalledTimes(API_REQUESTS_PER_SECOND);
    await vi.advanceTimersByTimeAsync(20_000);
    await all;
    expect(base).toHaveBeenCalledTimes(150);
    // No 10-second window holds 120 requests.
    const busiest = Math.max(
      ...sent.map((t) => sent.filter((u) => u >= t && u < t + 10_000).length),
    );
    expect(busiest).toBeLessThan(120);
  } finally {
    vi.useRealTimers();
  }
});

it("uploads descriptions from many callers in batches of at most 50", async () => {
  const batches: string[][] = [];
  const singles: string[] = [];
  const put = jdBatcher(
    async (blobs) => {
      batches.push(blobs.map((b) => b.hash));
      return [];
    },
    async (hash) => void singles.push(hash),
  );
  const small = new Uint8Array(10);
  await Promise.all(Array.from({ length: 120 }, (_, i) => put(`h${i}`, small)));
  expect(batches.map((b) => b.length)).toEqual([50, 50, 20]);
  expect(batches.flat()).toEqual(Array.from({ length: 120 }, (_, i) => `h${i}`));
  // A large description goes on its own.
  await put("big", new Uint8Array(3 * 1024 * 1024));
  expect(singles).toEqual(["big"]);
});

it("rejects only the caller whose description the API refused", async () => {
  const put = jdBatcher(
    async () => [{ hash: "b", error: "Hash mismatch" }],
    async () => {},
  );
  const results = await Promise.allSettled([
    put("a", new Uint8Array(1)),
    put("b", new Uint8Array(1)),
  ]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
});

it("fails every caller in a batch when its upload fails", async () => {
  const put = jdBatcher(
    async () => {
      throw new Error("503");
    },
    async () => {},
  );
  const results = await Promise.allSettled([
    put("a", new Uint8Array(1)),
    put("b", new Uint8Array(1)),
  ]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
});

it("sends the runner key only when it has one", async () => {
  const keys: (string | null)[] = [];
  const fake: typeof fetch = async (input) => {
    keys.push((input as Request).headers.get("x-tallo-runner"));
    return Response.json({ changed: [] });
  };
  await createApi("https://api.test", "t", fake, "k".repeat(64)).diff("run-1", []);
  await createApi("https://api.test", "t", fake, "").diff("run-1", []);
  expect(keys).toEqual(["k".repeat(64), null]);
});

it("sends a batch to the API as base64 in one request", async () => {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const api = createApi("https://api.test", "t", async (input) => {
    const req = input as Request;
    seen.push({ method: req.method, path: new URL(req.url).pathname, body: await req.json() });
    return Response.json({ stored: 2, rejected: [] });
  });
  await Promise.all([
    api.putJd("a".repeat(64), new Uint8Array([1, 2])),
    api.putJd("b".repeat(64), new Uint8Array([3])),
  ]);
  expect(seen).toEqual([
    {
      method: "POST",
      path: "/v1/blobs/jd",
      body: {
        blobs: [
          { hash: "a".repeat(64), gz: "AQI=" },
          { hash: "b".repeat(64), gz: "Aw==" },
        ],
      },
    },
  ]);
});

it("waits out the API's D1 overload window before retrying ingest", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>();
  fetch.mockResolvedValueOnce(
    new Response('{"error":"Database busy; retry later"}', {
      status: 503,
      headers: { "Retry-After": "10", "Content-Type": "application/json" },
    }),
  );
  fetch.mockResolvedValueOnce(Response.json({ changed: ["7"] }));
  try {
    const result = createApi("https://api.test", "test", fetch).diff("run-1", []);
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(["7"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
