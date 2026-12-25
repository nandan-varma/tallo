import { failureOf } from "@tallo/http";
import { expect, it, vi } from "vitest";
import { createHttpIngest, IngestHttpError, jdBatcher, leaseKeeper } from "../src/ingest-http.ts";

/** A run start for a board with nothing to diff. */
const SYNC = {
  run: {
    runId: "run-00000001",
    source: {
      id: "greenhouse:acme",
      platform: "greenhouse",
      key: "acme",
      company: "Acme",
      params: {},
    },
    runnerId: "test",
    collectorVersion: "t",
    startedAt: 1,
  },
  finish: {
    listingComplete: false,
    detailsComplete: false,
    emptyIsAuthoritative: false,
    requests: 1,
    finishedAt: 2,
    issues: [],
    boardNotFound: false,
    notModified: false,
  },
};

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
  }).syncRun(SYNC);
  await createHttpIngest({
    baseUrl: "https://api.test",
    token: "t",
    fetch: fake,
    runnerKey: "",
  }).syncRun(SYNC);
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
    }).syncRun(SYNC);
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ changed: ["7"] });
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
  expect(await api.syncRun(SYNC)).toEqual({ changed: ["9"] });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("surfaces 409 busy as an IngestHttpError without retrying", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ error: "Source is already running" }, { status: 409 }),
  );
  const api = createHttpIngest({ baseUrl: "https://api.test", token: "test", fetch });
  const error = await api.syncRun(SYNC).catch((e: unknown) => e);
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
  const error = await api.syncRun(SYNC).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(IngestHttpError);
  expect(error).toMatchObject({
    status: 404,
    data: { error: "Not found" },
  });
  expect((error as Error).message).toContain("v1/runs: 404");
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
  await expect(api.syncRun(SYNC)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("starts a run with one POST carrying the run, its finish and its listing", async () => {
  const seen: { path: string; body: unknown }[] = [];
  const api = createHttpIngest({
    baseUrl: "https://api.test/",
    token: "t",
    fetch: async (input) => {
      const req = input as Request;
      seen.push({ path: new URL(req.url).pathname, body: await req.json() });
      return Response.json({ changed: ["1"] });
    },
  });
  const postings = [{ id: "1", hash: "a".repeat(64) }];
  expect(await api.syncRun({ ...SYNC, postings })).toEqual({ changed: ["1"] });
  expect(seen).toEqual([{ path: "/v1/runs", body: { ...SYNC, postings } }]);
});

it("renews every held run in one request per interval, only while one is held", async () => {
  vi.useFakeTimers();
  const sent: string[][] = [];
  try {
    const hold = leaseKeeper(async (ids) => {
      sent.push(ids);
      return [];
    }, 1000);
    const releaseA = hold("a", () => {});
    const releaseB = hold("b", () => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([["a", "b"]]);
    releaseA();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([["a", "b"], ["b"]]);
    releaseB();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("tells each run when its renewal failed, and once when the server no longer holds it", async () => {
  vi.useFakeTimers();
  const lapses: string[] = [];
  const sent: string[][] = [];
  try {
    let fail = false;
    const hold = leaseKeeper(async (ids) => {
      sent.push(ids);
      if (fail) throw new Error("api down");
      return ids.filter((id) => id === "b");
    }, 1000);
    hold("a", (reason) => lapses.push(`a: ${reason}`));
    hold("b", (reason) => lapses.push(`b: ${reason}`));
    await vi.advanceTimersByTimeAsync(1000);
    expect(lapses).toEqual([
      "b: the server no longer holds the run (finished, reaped or its lease lapsed)",
    ]);
    fail = true;
    await vi.advanceTimersByTimeAsync(1000);
    // The lost run is not renewed again; a failed beat is reported to every run still held.
    expect(sent).toEqual([["a", "b"], ["a"]]);
    expect(lapses.slice(1)).toEqual(["a: heartbeat failed: Error: api down"]);
  } finally {
    vi.useRealTimers();
  }
});

it("posts held run ids to the heartbeat route", async () => {
  vi.useFakeTimers();
  const seen: { path: string; body: unknown }[] = [];
  try {
    const api = createHttpIngest({
      baseUrl: "https://api.test",
      token: "t",
      heartbeatMs: 1000,
      fetch: async (input) => {
        const req = input as Request;
        seen.push({ path: new URL(req.url).pathname, body: await req.json() });
        return Response.json({ lost: [] });
      },
    });
    const release = api.hold("run-1", () => {});
    await vi.advanceTimersByTimeAsync(1000);
    release();
    expect(seen).toEqual([{ path: "/v1/runs/heartbeat", body: { runIds: ["run-1"] } }]);
  } finally {
    vi.useRealTimers();
  }
});
