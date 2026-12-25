import { describe, expect, it } from "vitest";
import { createHostBreaker, createHostLimiter, createHttp, HttpError } from "../src/index.ts";

/** A breaker on a clock the test moves. */
function clocked(
  options: {
    threshold?: number;
    forbiddenThreshold?: number;
    cooldownMs?: number;
    maxCooldownMs?: number;
  } = {},
) {
  let now = 1_000_000;
  const breaker = createHostBreaker({
    threshold: 3,
    forbiddenThreshold: 3,
    cooldownMs: 1000,
    ...options,
    now: () => now,
  });
  const advance = (ms: number): void => {
    now += ms;
  };
  return { breaker, advance };
}

const refuse = (breaker: ReturnType<typeof createHostBreaker>, times: number, status = 403) => {
  for (let i = 0; i < times; i++) {
    breaker.admit("h", "https://h/x");
    breaker.report("h", status);
  }
};

describe("createHostBreaker", () => {
  it("lets requests through until the threshold of refusals in a row", () => {
    const { breaker } = clocked();
    refuse(breaker, 2);
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
    breaker.report("h", 403);
    expect(() => breaker.admit("h", "https://h/x")).toThrow(HttpError);
  });

  it("keeps separate counters for 429s and plain 403s, ignoring other statuses", () => {
    const { breaker } = clocked({ forbiddenThreshold: 8 });
    breaker.report("h", 403);
    breaker.report("h", 500);
    breaker.report("h", 404);
    breaker.report("h", 429);
    breaker.report("h", 403);
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
    for (let i = 0; i < 5; i++) breaker.report("h", 403);
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
    breaker.report("h", 403);
    expect(() => breaker.admit("h", "https://h/x")).toThrow(/refusing/);
    // A 429 counts toward the 3 threshold on its own; plain 403s do not add to it.
    for (let i = 0; i < 2; i++) breaker.report("rate", 403);
    for (let i = 0; i < 3; i++) breaker.report("rate", 429);
    expect(() => breaker.admit("rate", "https://rate/x")).toThrow(/refusing/);
  });

  it("a success resets the count", () => {
    const { breaker } = clocked();
    refuse(breaker, 2);
    breaker.report("h", 200);
    refuse(breaker, 2);
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
  });

  it("fails fast with a blocked error that says how long to wait", () => {
    const { breaker, advance } = clocked();
    refuse(breaker, 3);
    advance(400);
    try {
      breaker.admit("h", "https://h/x");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).kind).toBe("blocked");
      expect((error as HttpError).retryAfterMs).toBe(600);
      expect((error as HttpError).host).toBe("h");
      expect((error as HttpError).breaker).toBe(true);
      expect((error as HttpError).message).toContain("1 s");
    }
  });

  it("lets exactly one probe through when the cooldown ends, and closes on its success", () => {
    const { breaker, advance } = clocked();
    refuse(breaker, 3);
    advance(1000);
    breaker.admit("h", "https://h/x");
    expect(() => breaker.admit("h", "https://h/x")).toThrow(/probed/);
    breaker.report("h", 200);
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
  });

  it("reopens for twice as long when the probe is refused, up to the maximum", () => {
    const { breaker, advance } = clocked({ maxCooldownMs: 3000 });
    refuse(breaker, 3);
    const waits: number[] = [];
    for (let round = 0; round < 4; round++) {
      advance(10_000);
      breaker.admit("h", "https://h/x");
      breaker.report("h", 403);
      try {
        breaker.admit("h", "https://h/x");
      } catch (error) {
        waits.push((error as HttpError).retryAfterMs ?? 0);
      }
    }
    expect(waits).toEqual([2000, 3000, 3000, 3000]);
  });

  it("a probe with no answer is retried instead of stuck", () => {
    const { breaker, advance } = clocked();
    refuse(breaker, 3);
    advance(1000);
    breaker.admit("h", "https://h/x");
    breaker.report("h", 0);
    expect(() => breaker.admit("h", "https://h/x")).not.toThrow();
  });

  it("keeps hosts apart", () => {
    const { breaker } = clocked();
    refuse(breaker, 3);
    expect(() => breaker.admit("other", "https://other/x")).not.toThrow();
  });

  it("defaults to tripping after 3 429s and 8 plain 403s", () => {
    const now = 1_000_000;
    const rate = createHostBreaker({ now: () => now });
    for (let i = 0; i < 2; i++) {
      rate.admit("h", "https://h/x");
      rate.report("h", 429);
    }
    expect(() => rate.admit("h", "https://h/x")).not.toThrow();
    rate.report("h", 429);
    expect(() => rate.admit("h", "https://h/x")).toThrow(HttpError);
    const forbidden = createHostBreaker({ now: () => now });
    for (let i = 0; i < 7; i++) {
      forbidden.admit("f", "https://f/x");
      forbidden.report("f", 403);
    }
    expect(() => forbidden.admit("f", "https://f/x")).not.toThrow();
    forbidden.report("f", 403);
    expect(() => forbidden.admit("f", "https://f/x")).toThrow(HttpError);
  });

  it("trips at once on a Cloudflare challenge", () => {
    const { breaker } = clocked();
    breaker.report("h", 403, { cfMitigated: true });
    expect(() => breaker.admit("h", "https://h/x")).toThrow(HttpError);
    expect(breaker.openFor("h")).toBeGreaterThan(0);
  });

  it("trips at once on a long Retry-After, capped at the maximum cooldown", () => {
    const { breaker, advance } = clocked({ maxCooldownMs: 600_000 });
    breaker.report("h", 429, { retryAfterMs: 10 * 60_000 });
    try {
      breaker.admit("h", "https://h/x");
      expect.unreachable();
    } catch (error) {
      expect((error as HttpError).retryAfterMs).toBe(600_000);
      expect((error as HttpError).host).toBe("h");
    }
    advance(1_000_000);
    breaker.admit("h", "https://h/x");
    breaker.report("h", 429, { retryAfterMs: 60 * 60_000 });
    expect(breaker.openFor("h")).toBe(600_000);
  });

  it("holds the host for a Retry-After longer than the inline wait, even below the cooldown", () => {
    const { breaker, advance } = clocked({ cooldownMs: 5 * 60_000 });
    // Two minutes is waited out inline by the request itself: not a hold.
    breaker.report("h", 429, { retryAfterMs: 120_000 });
    expect(breaker.openFor("h")).toBe(0);
    // Three minutes is longer than any request waits: nothing may ask the host before then.
    breaker.report("h", 429, { retryAfterMs: 180_000 });
    expect(breaker.openFor("h")).toBe(180_000);
    advance(179_999);
    expect(() => breaker.admit("h", "https://h/x")).toThrow(HttpError);
  });

  it("openFor and state report the cooldown, probe and tripped flags", () => {
    const { breaker, advance } = clocked();
    expect(breaker.openFor("h")).toBe(0);
    expect(breaker.state("h")).toEqual({ openMs: 0, probing: false, tripped: false });
    refuse(breaker, 3);
    expect(breaker.openFor("h")).toBe(1000);
    expect(breaker.state("h")).toEqual({ openMs: 1000, probing: false, tripped: true });
    advance(400);
    expect(breaker.openFor("h")).toBe(600);
    advance(600);
    expect(breaker.openFor("h")).toBe(0);
    breaker.admit("h", "https://h/x");
    expect(breaker.openFor("h")).toBe(0);
    expect(breaker.state("h")).toEqual({ openMs: 0, probing: true, tripped: true });
    breaker.report("h", 200);
    expect(breaker.state("h")).toEqual({ openMs: 0, probing: false, tripped: false });
  });

  it("snapshots, restores with trips, and decays entries older than 24 h", () => {
    const { breaker, advance } = clocked();
    refuse(breaker, 3);
    const snap = breaker.snapshot();
    expect(Object.keys(snap)).toEqual(["h"]);
    expect(snap.h).toMatchObject({ trips: 1, openUntil: 1_001_000, lastRefusalAt: 1_000_000 });
    advance(24 * 3_600_000 + 1);
    const fresh = createHostBreaker({
      cooldownMs: 1000,
      now: () => 1_000_000 + 24 * 3_600_000 + 1,
    });
    fresh.restore(snap, 1_000_000 + 24 * 3_600_000 + 1);
    expect(fresh.openFor("h")).toBe(0);
    expect(fresh.snapshot()).toEqual({});

    let now = 1_000_000;
    const restored = createHostBreaker({ cooldownMs: 1000, now: () => now });
    restored.restore(snap, now);
    expect(restored.openFor("h")).toBe(1000);
    now += 1000;
    restored.admit("h", "https://h/x");
    restored.report("h", 403);
    expect(restored.snapshot().h!.trips).toBe(2);
  });
});

describe("createHttp with a breaker", () => {
  const blockedSite = () => {
    const calls = { n: 0 };
    const fetchImpl: typeof fetch = async () => {
      calls.n++;
      return new Response("blocked", { status: 403 });
    };
    return { calls, fetchImpl };
  };

  it("stops sending requests to a host that keeps answering 403", async () => {
    const { calls, fetchImpl } = blockedSite();
    const http = createHttp({
      fetch: fetchImpl,
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      breaker: createHostBreaker({ threshold: 3, forbiddenThreshold: 3 }),
    });
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) {
      try {
        await http.getJson("https://api.example.com/x");
      } catch (error) {
        outcomes.push(`${(error as HttpError).kind}:${(error as HttpError).status}`);
      }
    }
    expect(calls.n).toBe(3);
    expect(outcomes).toEqual([
      "http:403",
      "http:403",
      "blocked:0",
      "blocked:0",
      "blocked:0",
      "blocked:0",
      "blocked:0",
      "blocked:0",
    ]);
  });

  it("fails fast before waiting out a long host gap while the breaker is open", async () => {
    let calls = 0;
    const breaker = createHostBreaker({ cooldownMs: 60_000 });
    breaker.report("api.example.com", 403, { cfMitigated: true });
    const limiter = createHostLimiter({ minHostIntervalMs: 5_000 });
    const http = createHttp({
      fetch: async () => {
        calls++;
        return new Response("{}");
      },
      allowedHosts: ["api.example.com"],
      limiter,
      breaker,
    });
    const started = Date.now();
    await expect(http.getJson("https://api.example.com/x")).rejects.toMatchObject({
      kind: "blocked",
      host: "api.example.com",
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toBe(0);
  });

  it("clients that share a limiter share the breaker", async () => {
    const { calls, fetchImpl } = blockedSite();
    const limiter = createHostLimiter({});
    const client = () =>
      createHttp({
        fetch: fetchImpl,
        allowedHosts: ["a.example.com"],
        retryDelay: () => 0,
        limiter,
      });
    const [one, two] = [client(), client()];
    for (let i = 0; i < 8; i++) await one.getJson("https://a.example.com/x").catch(() => {});
    const before = calls.n;
    await expect(two.getJson("https://a.example.com/x")).rejects.toMatchObject({ kind: "blocked" });
    expect(calls.n).toBe(before);
  });

  it("does not trip on an ordinary 404 or on a few refusals between successes", async () => {
    let n = 0;
    const fetchImpl: typeof fetch = async () => {
      n++;
      return n % 3 === 0
        ? new Response("{}", { status: 200 })
        : new Response("no", { status: 403 });
    };
    const http = createHttp({
      fetch: fetchImpl,
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      breaker: createHostBreaker({ threshold: 3 }),
    });
    for (let i = 0; i < 12; i++) await http.getJson("https://api.example.com/x").catch(() => {});
    expect(n).toBe(12);
  });

  it("counts inline-retried 429s, retries a 429 at most once, and stops once open", async () => {
    let calls = 0;
    const breaker = createHostBreaker({ threshold: 3, cooldownMs: 60_000 });
    const http = createHttp({
      fetch: async () => {
        calls++;
        return new Response("{}", { status: 429 });
      },
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      breaker,
    });
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i++) {
      try {
        await http.getJson("https://api.example.com/x");
      } catch (error) {
        outcomes.push(`${(error as HttpError).kind}:${(error as HttpError).status}`);
      }
    }
    // Call 1: 429 + one inline retry = 2 refusals. Call 2: the 3rd refusal trips the breaker and the retry stops.
    expect(calls).toBe(3);
    expect(outcomes).toEqual(["http:429", "blocked:0", "blocked:0", "blocked:0"]);
  });

  it("a Cloudflare challenge header trips the breaker and returns blocked on that answer", async () => {
    let calls = 0;
    const http = createHttp({
      fetch: async () => {
        calls++;
        return new Response("challenge", {
          status: 403,
          headers: { "cf-mitigated": "challenge" },
        });
      },
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      breaker: createHostBreaker({ threshold: 10 }),
    });
    await expect(http.getJson("https://api.example.com/x")).rejects.toMatchObject({
      kind: "blocked",
      host: "api.example.com",
      breaker: true,
    });
    await expect(http.getJson("https://api.example.com/x")).rejects.toMatchObject({
      kind: "blocked",
    });
    expect(calls).toBe(1);
  });

  it("shared-limiter plain 403s do not block another board on the host before 8", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return new Response("no", { status: 403 });
    };
    const limiter = createHostLimiter({});
    const client = () =>
      createHttp({
        fetch: fetchImpl,
        allowedHosts: ["api.example.com"],
        retryDelay: () => 0,
        limiter,
      });
    const [one, two] = [client(), client()];
    for (let i = 0; i < 7; i++) await one.getJson("https://api.example.com/x").catch(() => {});
    expect(calls).toBe(7);
    await two.getJson("https://api.example.com/x").catch(() => {});
    expect(calls).toBe(8);
  });

  it("a probe that fails with a network error does not wedge the breaker", async () => {
    let now = 1_000_000;
    const breaker = createHostBreaker({ cooldownMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) {
      breaker.admit("api.example.com", "https://api.example.com/x");
      breaker.report("api.example.com", 429);
    }
    now += 1000;
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls <= 2) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const http = createHttp({
      fetch: fetchImpl,
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      maxRetries: 1,
      breaker,
    });
    await expect(http.getJson("https://api.example.com/x")).rejects.toMatchObject({
      kind: "network",
    });
    expect(breaker.state("api.example.com")).toMatchObject({ probing: false, tripped: true });
    const res = await http.getJson("https://api.example.com/x");
    expect(res.data).toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  it("a 2xx in flight when another request trips the breaker still resolves", async () => {
    let resolveFirst: (res: Response) => void = () => {};
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    let firstStarted = false;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        firstStarted = true;
        return first;
      }
      return new Response("challenge", {
        status: 403,
        headers: { "cf-mitigated": "challenge" },
      });
    };
    const http = createHttp({
      fetch: fetchImpl,
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      breaker: createHostBreaker(),
    });
    const inFlight = http.getJson("https://api.example.com/one");
    while (!firstStarted) await new Promise((resolve) => setTimeout(resolve, 0));
    const tripping = http.getJson("https://api.example.com/two");
    await expect(tripping).rejects.toMatchObject({ kind: "blocked" });
    resolveFirst(new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    expect((await inFlight).data).toEqual({ ok: 1 });
  });

  it("does not retry a 429 that trips the breaker with a long Retry-After", async () => {
    let calls = 0;
    const breaker = createHostBreaker({ threshold: 10 });
    const http = createHttp({
      fetch: async () => {
        calls++;
        return new Response("{}", { status: 429, headers: { "retry-after": "600" } });
      },
      allowedHosts: ["api.example.com"],
      retryDelay: () => 0,
      breaker,
    });
    await expect(http.getJson("https://api.example.com/x")).rejects.toMatchObject({
      kind: "blocked",
      host: "api.example.com",
    });
    expect(calls).toBe(1);
    expect(breaker.openFor("api.example.com")).toBeGreaterThan(500_000);
  });
});
