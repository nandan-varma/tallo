import { describe, expect, it, vi } from "vitest";
import {
  backoffMs,
  createHttp,
  failureOf,
  HttpError,
  hostAllowed,
  isAddressLiteral,
} from "../src/index.ts";

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers });

function make(fetchImpl: typeof fetch, extra = {}) {
  return createHttp({
    fetch: fetchImpl,
    allowedHosts: ["api.example.com", "*.cdn.test"],
    retryDelay: () => 0,
    ...extra,
  });
}

describe("time accounting", () => {
  it("reports limiter waits, retry sleeps and bytes", async () => {
    const waits = { limiter: 0, retry: 0 };
    let bytes = 0;
    let calls = 0;
    const f: typeof fetch = async () => (++calls === 1 ? json({}, 429) : json({ ok: true }));
    const http = make(f, {
      retryDelay: () => 40,
      onWait: (kind: "limiter" | "retry", ms: number) => {
        waits[kind] += ms;
      },
      onBytes: (n: number) => {
        bytes += n;
      },
    });
    await http.getJson("https://api.example.com/x");
    expect(waits.retry).toBeGreaterThanOrEqual(35);
    expect(waits.retry).toBeLessThan(200);
    expect(waits.limiter).toBeLessThan(30);
    expect(bytes).toBe('{"ok":true}'.length);
  });
});

describe("isAddressLiteral", () => {
  it("refuses every IP address, private or public", () => {
    for (const host of [
      "0.0.0.0",
      "10.1.2.3",
      "127.0.0.1",
      "169.254.169.254",
      "192.168.1.1",
      "8.8.8.8",
      "[::1]",
      "[fe80::1]",
      "[::ffff:7f00:1]",
    ])
      expect(isAddressLiteral(host), host).toBe(true);
    // The URL parser normalizes other IPv4 spellings to dotted decimal first.
    expect(isAddressLiteral(new URL("https://0x7f.1/").hostname)).toBe(true);
  });

  it("lets names through to the allowlist", () => {
    for (const host of ["api.example.com", "1password.com", "jobs.3m.com"])
      expect(isAddressLiteral(host), host).toBe(false);
  });

  it("is what the client applies to a literal URL host", async () => {
    const f = vi.fn<typeof fetch>();
    await expect(make(f).getJson("https://[::ffff:7f00:1]/")).rejects.toMatchObject({
      kind: "blocked",
    });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("hostAllowed", () => {
  it("matches exact and wildcard hosts", () => {
    expect(hostAllowed("api.example.com", ["api.example.com"])).toBe(true);
    expect(hostAllowed("a.cdn.test", ["*.cdn.test"])).toBe(true);
    expect(hostAllowed("cdn.test", ["*.cdn.test"])).toBe(false);
    expect(hostAllowed("evil.com", ["api.example.com"])).toBe(false);
  });
});

describe("backoffMs", () => {
  it("doubles from one second and never sleeps less than half the slot", () => {
    expect(backoffMs(1, () => 0)).toBe(500);
    expect(backoffMs(2, () => 0)).toBe(1000);
    expect(backoffMs(3, () => 0)).toBe(2000);
    expect(backoffMs(3, () => 1)).toBeCloseTo(4000);
  });

  it("caps the slot at 30 seconds", () => {
    expect(backoffMs(20, () => 1)).toBeCloseTo(30_000);
    expect(backoffMs(20, () => 0)).toBe(15_000);
  });
});

describe("conditional requests", () => {
  const notModified = () => new Response(null, { status: 304, headers: { etag: 'W/"v1"' } });

  it("passes headers through and reports the ETag of a 200", async () => {
    const seen: (string | null)[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push(
        new Headers(init?.headers).get("if-none-match") ??
          (input as Request).headers?.get("if-none-match"),
      );
      return json({ ok: true }, 200, { etag: 'W/"v1"' });
    };
    const res = await make(fetchImpl).getJson("https://api.example.com/x", {
      headers: { "if-none-match": 'W/"v0"' },
      okStatuses: [304],
    });
    expect(seen).toEqual(['W/"v0"']);
    expect(res).toMatchObject({ status: 200, data: { ok: true }, etag: 'W/"v1"' });
  });

  it("returns a 304 as a response, not a redirect, when the caller allows it", async () => {
    const fetchImpl = vi.fn(async () => notModified());
    const res = await make(fetchImpl as unknown as typeof fetch).getJson(
      "https://api.example.com/x",
      {
        okStatuses: [304],
      },
    );
    expect(res).toMatchObject({ status: 304, data: null, etag: 'W/"v1"' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("still treats a 304 as an error when the caller did not ask for it", async () => {
    const fetchImpl = (async () => notModified()) as unknown as typeof fetch;
    await expect(make(fetchImpl).getJson("https://api.example.com/x")).rejects.toBeInstanceOf(
      HttpError,
    );
  });
});

describe("createHttp", () => {
  it("sends an accept-language header and lets a request override it", async () => {
    const seen: (string | null)[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push(
        new Headers(init?.headers).get("accept-language") ??
          (input instanceof Request ? input.headers.get("accept-language") : null),
      );
      return json({ ok: true });
    };
    const http = make(fetchImpl);
    await http.getJson("https://api.example.com/x");
    await http.getJson("https://api.example.com/x", {
      headers: { "accept-language": "fr-FR,fr;q=0.9" },
    });
    expect(seen).toEqual(["en-US,en;q=0.9", "fr-FR,fr;q=0.9"]);
  });

  it("parses JSON and retries 5xx then succeeds", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ ok: 1 }));
    const res = await make(f).getJson("https://api.example.com/x");
    expect(res.data).toEqual({ ok: 1 });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("does not retry 404 and surfaces the status", async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(json({}, 404));
    await expect(make(f).getJson("https://api.example.com/x")).rejects.toMatchObject({
      status: 404,
    });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("returns okStatuses as data", async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(json({ error: "none" }, 404));
    const res = await make(f).getJson("https://api.example.com/x", { okStatuses: [404] });
    expect(res.status).toBe(404);
  });

  it("blocks disallowed hosts, http, and private addresses without fetching", async () => {
    const f = vi.fn<typeof fetch>();
    const http = make(f);
    for (const url of [
      "https://evil.com/",
      "http://api.example.com/",
      "https://127.0.0.1/",
      "https://localhost/",
    ]) {
      await expect(http.getJson(url)).rejects.toMatchObject({ kind: "blocked" });
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("re-checks redirect targets against the allowlist", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://evil.com/" } }),
      );
    await expect(make(f).getJson("https://api.example.com/x")).rejects.toBeInstanceOf(HttpError);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("marks a redirect with no Location as retryable (Oracle's unplanned-outage page)", async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 302 }));
    const error = await make(f)
      .getJson("https://api.example.com/x")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 302, message: "Redirect without location" });
    expect(failureOf(error).retryable).toBe(true);
  });

  it("names Oracle's unplanned outage when its header marks a locationless redirect", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { "x-oracle-rats-data": "unplanned-outage" } }),
      );
    const error = await make(f)
      .getJson("https://api.example.com/x")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 302,
      message: "Oracle Cloud is in an unplanned outage (302 without Location)",
    });
    expect(failureOf(error).retryable).toBe(true);
  });

  it("reports a redirect off the allowlist as its own kind, without fetching the target", async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        status: 301,
        headers: { location: "https://community.workday.com/gone" },
      }),
    );
    await expect(make(f).getJson("https://api.example.com/x")).rejects.toMatchObject({
      kind: "redirect",
      status: 301,
    });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("retries a request that timed out, then succeeds", async () => {
    const f = vi.fn<typeof fetch>().mockImplementationOnce(
      (input) =>
        new Promise((_resolve, reject) => {
          (input as Request).signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    f.mockResolvedValueOnce(json({ ok: 1 }));
    const res = await make(f, { timeoutMs: 10 }).getJson("https://api.example.com/x");
    expect(res.data).toEqual({ ok: 1 });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("a body that stalls after the headers is a network failure, and its stream is cancelled", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("[1,"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const f = vi.fn<typeof fetch>().mockResolvedValue(new Response(stalled, { status: 200 }));
    await expect(
      make(f, { timeoutMs: 5_000, bodyTimeoutMs: 20, maxRetries: 0 }).getText(
        "https://api.example.com/",
      ),
    ).rejects.toMatchObject({ kind: "network" });
    expect(cancelled).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("retries a body that stalls after the headers, then succeeds", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("[1,"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(stalled, { status: 200 }))
      .mockResolvedValueOnce(json({ ok: 1 }));
    const res = await make(f, { bodyTimeoutMs: 20 }).getJson("https://api.example.com/x");
    expect(res.data).toEqual({ ok: 1 });
    expect(cancelled).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("a body that arrives in time is read whole, with no body timeout in the way", async () => {
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode("ok"));
        await new Promise((r) => setTimeout(r, 5));
        controller.enqueue(new TextEncoder().encode("!"));
        controller.close();
      },
    });
    const f = vi.fn<typeof fetch>().mockResolvedValue(new Response(slow, { status: 200 }));
    const res = await make(f, { bodyTimeoutMs: 1_000 }).getText("https://api.example.com/");
    expect(res.data).toBe("ok!");
  });

  it("rejects oversized and non-JSON bodies", async () => {
    const big = vi.fn<typeof fetch>().mockResolvedValue(new Response("x".repeat(100)));
    await expect(
      make(big, { maxResponseBytes: 10 }).getText("https://api.example.com/"),
    ).rejects.toMatchObject({ kind: "blocked" });
    const bad = vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>"));
    await expect(make(bad).getJson("https://api.example.com/")).rejects.toMatchObject({
      kind: "schema",
    });
  });

  it("waits out a 429 Retry-After longer than 30 seconds before retrying", async () => {
    vi.useFakeTimers();
    try {
      const f = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({}, 429, { "retry-after": "45" }))
        .mockResolvedValueOnce(json({ ok: 1 }));
      const pending = make(f, { retryDelay: undefined }).getJson("https://api.example.com/x");
      await vi.advanceTimersByTimeAsync(44_000);
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await pending).data).toEqual({ ok: 1 });
      expect(f).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after maxRetries on network failure", async () => {
    const f = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("boom"));
    await expect(
      make(f, { maxRetries: 2 }).getJson("https://api.example.com/"),
    ).rejects.toMatchObject({ kind: "network" });
    expect(f).toHaveBeenCalledTimes(3);
  });
});

it("preserves a final 429 Retry-After for board-level retry decisions", async () => {
  const http = make(async () => json({}, 429, { "retry-after": "7" }), { maxRetries: 0 });
  const error = await http.getJson("https://api.example.com/x").catch((error: unknown) => error);
  expect(error).toBeInstanceOf(HttpError);
  expect(failureOf(error)).toEqual({ retryable: true, status: 429, retryAfterMs: 7000 });
});
