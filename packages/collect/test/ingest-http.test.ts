import { failureOf } from "@tallo/http";
import { expect, it, vi } from "vitest";
import { createHttpIngest, IngestHttpError, jdBatcher } from "../src/ingest-http.ts";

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
  await createHttpIngest({
    baseUrl: "https://api.test",
    token: "t",
    fetch: fake,
    runnerKey: "k".repeat(64),
  }).diff("run-1", []);
  await createHttpIngest({
    baseUrl: "https://api.test",
    token: "t",
    fetch: fake,
    runnerKey: "",
  }).diff("run-1", []);
  expect(keys).toEqual(["k".repeat(64), null]);
});

it("sends a batch to the API as base64 in one request", async () => {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const api = createHttpIngest({
    baseUrl: "https://api.test",
    token: "t",
    fetch: async (input) => {
      const req = input as Request;
      seen.push({ method: req.method, path: new URL(req.url).pathname, body: await req.json() });
      return Response.json({ stored: 2, rejected: [] });
    },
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
    const result = createHttpIngest({
      baseUrl: "https://api.test",
      token: "test",
      fetch,
    }).diff("run-1", []);
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(["7"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("retries 5xx and 429, then returns the successful response", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("busy", { status: 500 }))
    .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
    .mockResolvedValueOnce(Response.json({ changed: ["9"] }));
  const api = createHttpIngest({
    baseUrl: "https://api.test",
    token: "test",
    fetch,
    retryDelay: async () => {},
  });
  expect(await api.diff("run-1", [])).toEqual(["9"]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("surfaces 409 busy as an IngestHttpError without retrying", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ error: "Source is already running" }, { status: 409 }),
  );
  const api = createHttpIngest({ baseUrl: "https://api.test", token: "test", fetch });
  const error = await api.diff("run-1", []).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(IngestHttpError);
  expect(error).toMatchObject({
    status: 409,
    data: { error: "Source is already running" },
  });
  expect((error as Error).message).toContain("Source is already running");
  expect(failureOf(error)).toMatchObject({ retryable: true, status: 409 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("surfaces a 404 on an unknown route loudly without retrying", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ error: "Not found" }, { status: 404 }),
  );
  const api = createHttpIngest({ baseUrl: "https://api.test", token: "test", fetch });
  const error = await api.diff("run-1", []).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(IngestHttpError);
  expect(error).toMatchObject({
    status: 404,
    data: { error: "Not found" },
  });
  expect((error as Error).message).toContain("v1/runs/run-1/diff");
  expect(failureOf(error)).toMatchObject({ retryable: false, status: 404 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("times out a stalled request and retries it up to the limit", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Promise<Response>(() => {}));
  const api = createHttpIngest({
    baseUrl: "https://api.test",
    token: "test",
    fetch,
    timeoutMs: 10,
    retryDelay: async () => {},
  });
  await expect(api.diff("run-1", [])).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(4);
});
