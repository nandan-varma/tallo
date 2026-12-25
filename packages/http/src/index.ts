import type { Http, HttpInit, HttpResponse, Json } from "@tallo/contracts";
import ky, { HTTPError, isNetworkError, isTimeoutError } from "ky";
import PQueue from "p-queue";

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly retryAfterMs: number | undefined;
  /** The host key the breaker refused, when the error came from a breaker. */
  readonly host: string | undefined;
  /** True only for errors thrown by a host breaker (distinct from the egress guard's `blocked`). */
  readonly breaker: boolean;
  /** Explicit retry override for a non-status answer that is expected to be transient. */
  readonly retryable: boolean | undefined;
  /** `redirect`: a redirect pointed off the host allowlist (the board moved or was retired). */
  readonly kind: "http" | "schema" | "network" | "blocked" | "redirect";
  constructor(
    kind: HttpError["kind"],
    message: string,
    url: string,
    status = 0,
    retryAfterMs?: number,
    host?: string,
    breaker = false,
    retryable?: boolean,
  ) {
    super(message);
    this.name = "HttpError";
    this.kind = kind;
    this.url = url;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.host = host;
    this.breaker = breaker;
    this.retryable = retryable;
  }
}

/**
 * The key a host is limited under. Workday and Oracle Cloud limit per pod, not per tenant, so every
 * `<tenant>.wdN.myworkdayjobs.com` shares `wdN.myworkdayjobs.com` and every `<tenant>.fa[.<pod>].oraclecloud.com`
 * shares `fa[.<pod>].oraclecloud.com`. Any other host is its own key.
 */
export function podKey(host: string): string {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  const m =
    /^[^.]+\.(wd\d+\.myworkdayjobs\.com)$/.exec(h) ??
    /^[^.]+\.(fa\.(?:[a-z0-9-]+\.)?oraclecloud\.com)$/.exec(h);
  return m?.[1] ?? h;
}

/**
 * The longest Retry-After a request waits out inline before its one retry. A 429 asking for longer holds the whole
 * host in the breaker instead, so no request to it (retry or another posting) goes out before the time it named.
 */
const INLINE_RETRY_AFTER_MS = 120_000;

/** One host's persisted breaker state. */
export interface BreakerSnapshot {
  trips: number;
  openUntil: number;
  lastRefusalAt: number;
}

/** A circuit breaker for one host key, shared by every client that shares a limiter. */
export interface HostBreaker {
  /**
   * Throws a `blocked` HttpError (with `retryAfterMs` and `host`) while the host is cooling down. When the cooldown
   * ends it lets exactly one probe request through; every other request keeps failing until that probe is reported.
   */
  admit(host: string, url: string): void;
  /**
   * One HTTP answer for the host (or 0 when no answer came back). `cfMitigated` marks a Cloudflare challenge and
   * `retryAfterMs` the response's Retry-After.
   */
  report(
    host: string,
    status: number,
    details?: { cfMitigated?: boolean; retryAfterMs?: number },
  ): void;
  /** Milliseconds until the cooldown ends; 0 when closed or a probe may go. */
  openFor(host: string): number;
  /** Read-only state for lane gating: remaining cooldown, probe in flight, and whether trips must be cleared. */
  state(host: string): { openMs: number; probing: boolean; tripped: boolean };
  /** Hosts with trips > 0 or an open cooldown. */
  snapshot(): Record<string, BreakerSnapshot>;
  /** Restore persisted state; entries whose last refusal is older than 24 h are dropped. */
  restore(snapshot: Record<string, BreakerSnapshot>, now: number): void;
}

interface HostBreakerOptions {
  /** Consecutive 429/Cloudflare refusals that open the breaker. Default 3. */
  threshold?: number;
  /** Consecutive plain 403 answers that open the breaker. Default 8. */
  forbiddenThreshold?: number;
  /** First cooldown; it doubles with each further trip. Default 5 minutes (a typical edge rate-limit window). */
  cooldownMs?: number;
  /** Upper bound for the doubling cooldown. Default 60 minutes. */
  maxCooldownMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

interface BreakerState {
  rateRefusals: number;
  forbiddenRefusals: number;
  trips: number;
  openUntil: number;
  probing: boolean;
  lastRefusalAt: number;
}

/**
 * Stops hammering a host that refuses us. An edge firewall (Starbucks' CloudFront) answers 403 to every request once an
 * IP passes its rate rule, and keeps counting the requests made while blocked; the collector's retries and its next
 * postings would extend the block for as long as they kept going. Rate refusals (429s and Cloudflare challenges) trip
 * the breaker after `threshold` answers; plain 403s need `forbiddenThreshold` (consent/private-board refusals are
 * normal on multi-tenant hosts). A Cloudflare challenge or a 429 with a long Retry-After trips it at once. After the
 * cooldown (5 minutes, doubling to an hour while probes keep being refused) one probe decides: any answer that is not
 * a refusal closes the breaker, another refusal reopens it. Other statuses (404, 5xx) neither count nor reset.
 */
export function createHostBreaker(options: HostBreakerOptions = {}): HostBreaker {
  const threshold = options.threshold ?? 3;
  const forbiddenThreshold = options.forbiddenThreshold ?? 8;
  const baseMs = options.cooldownMs ?? 5 * 60_000;
  const maxMs = options.maxCooldownMs ?? 60 * 60_000;
  const now = options.now ?? Date.now;
  const states = new Map<string, BreakerState>();
  const stateOf = (host: string): BreakerState => {
    let state = states.get(host);
    if (!state) {
      state = {
        rateRefusals: 0,
        forbiddenRefusals: 0,
        trips: 0,
        openUntil: 0,
        probing: false,
        lastRefusalAt: 0,
      };
      states.set(host, state);
    }
    return state;
  };
  const currentCooldown = (state: BreakerState) => Math.min(maxMs, baseMs * 2 ** state.trips);
  const trip = (state: BreakerState, waitMs = currentCooldown(state)): void => {
    const at = now();
    state.openUntil = at + Math.min(maxMs, waitMs);
    state.trips++;
    state.rateRefusals = 0;
    state.forbiddenRefusals = 0;
    state.probing = false;
    state.lastRefusalAt = at;
  };
  return {
    admit(host, url) {
      const state = states.get(host);
      if (!state || state.openUntil === 0) return;
      const wait = state.openUntil - now();
      if (wait > 0) {
        throw new HttpError(
          "blocked",
          `${host} is refusing requests (403/429); not asking again for ${Math.ceil(wait / 1000)} s`,
          url,
          0,
          wait,
          host,
          true,
        );
      }
      if (state.probing)
        throw new HttpError(
          "blocked",
          `${host} is being probed after a cooldown`,
          url,
          0,
          5_000,
          host,
          true,
        );
      state.probing = true;
    },
    report(host, status, details = {}) {
      const state = stateOf(host);
      const refused = status === 403 || status === 429;
      const cfMitigated = details.cfMitigated === true;
      const longRetryAfter =
        status === 429 &&
        details.retryAfterMs !== undefined &&
        details.retryAfterMs > INLINE_RETRY_AFTER_MS;
      const longWait =
        longRetryAfter && details.retryAfterMs !== undefined
          ? Math.min(maxMs, details.retryAfterMs)
          : undefined;
      if (state.probing) {
        if (refused || cfMitigated) trip(state, longWait);
        else if (status === 0) state.probing = false;
        else {
          state.rateRefusals = 0;
          state.forbiddenRefusals = 0;
          state.trips = 0;
          state.openUntil = 0;
          state.probing = false;
        }
        return;
      }
      if (cfMitigated) {
        trip(state, longWait);
        return;
      }
      if (status === 429) {
        state.lastRefusalAt = now();
        if (longWait !== undefined) {
          trip(state, longWait);
          return;
        }
        state.rateRefusals++;
        if (state.rateRefusals >= threshold) trip(state);
      } else if (status === 403) {
        state.lastRefusalAt = now();
        state.forbiddenRefusals++;
        if (state.forbiddenRefusals >= forbiddenThreshold) trip(state);
      } else if (status >= 200 && status < 300) {
        state.rateRefusals = 0;
        state.forbiddenRefusals = 0;
      }
    },
    openFor(host) {
      const state = states.get(host);
      return state ? Math.max(0, state.openUntil - now()) : 0;
    },
    state(host) {
      const state = states.get(host);
      if (!state) return { openMs: 0, probing: false, tripped: false };
      return {
        openMs: Math.max(0, state.openUntil - now()),
        probing: state.probing,
        tripped: state.trips > 0,
      };
    },
    snapshot() {
      const out: Record<string, BreakerSnapshot> = {};
      const at = now();
      for (const [host, state] of states) {
        if (state.trips === 0 && state.openUntil <= at) continue;
        out[host] = {
          trips: state.trips,
          openUntil: state.openUntil,
          lastRefusalAt: state.lastRefusalAt,
        };
      }
      return out;
    },
    restore(snapshot, at) {
      for (const [host, entry] of Object.entries(snapshot)) {
        if (!entry || !Number.isFinite(entry.lastRefusalAt) || !Number.isFinite(entry.trips))
          continue;
        if (!Number.isFinite(entry.openUntil)) continue;
        if (at - entry.lastRefusalAt > 24 * 3_600_000) continue;
        const state = stateOf(host);
        state.rateRefusals = 0;
        state.forbiddenRefusals = 0;
        state.trips = Math.max(0, Math.floor(entry.trips));
        state.openUntil = Math.max(0, entry.openUntil);
        state.probing = false;
        state.lastRefusalAt = entry.lastRefusalAt;
      }
    },
  };
}

/** One breaker per limiter, so every client that shares a limiter shares what it learned about a host. */
const breakers = new WeakMap<HostLimiter, HostBreaker>();
export function breakerFor(limiter: HostLimiter): HostBreaker {
  let breaker = breakers.get(limiter);
  if (!breaker) {
    breaker = createHostBreaker();
    breakers.set(limiter, breaker);
  }
  return breaker;
}

interface HostLimiterOptions {
  /** Maps a host to its limiting key (see `podKey`). Default: the host itself. */
  hostKey?: (host: string) => string;
  /** Concurrent in-flight requests per host: one number, or a function of the host. */
  perHostConcurrency?: number | ((host: string) => number);
  /** Minimum gap between request starts per host. */
  minHostIntervalMs?: number | ((host: string) => number);
}

/** Per-host queues. Share one instance across clients to bound a host process-wide. */
export interface HostLimiter {
  run<T>(host: string, task: () => Promise<T>): Promise<T>;
  /** Change the limits at runtime. Queued and future requests follow them; requests in flight finish. */
  setLimits(limits: { perHostConcurrency?: number; minHostIntervalMs?: number }): void;
  /**
   * A minimum start gap for one host, on top of the shared one: that host waits the larger of the two.
   * `undefined` or 0 removes it. Applies to the next request start.
   */
  setHostInterval?(host: string, ms: number | undefined): void;
}

export function createHostLimiter(options: HostLimiterOptions = {}): HostLimiter {
  let perHost: number | ((host: string) => number) = options.perHostConcurrency ?? 4;
  let interval: number | ((host: string) => number) = options.minHostIntervalMs ?? 0;
  const concurrencyOf = (host: string) => (typeof perHost === "function" ? perHost(host) : perHost);
  const hostIntervals = new Map<string, number>();
  const hosts = new Map<string, { queue: PQueue; nextStart: number }>();
  const keyOf = options.hostKey ?? ((host: string) => host);
  return {
    run<T>(rawHost: string, task: () => Promise<T>): Promise<T> {
      const host = keyOf(rawHost);
      let h = hosts.get(host);
      if (!h) {
        h = { queue: new PQueue({ concurrency: concurrencyOf(host) }), nextStart: 0 };
        hosts.set(host, h);
      }
      const state = h;
      // The start gap is reserved when a request gets its slot, so a change applies to the next start.
      return state.queue.add(async () => {
        const gap = Math.max(
          typeof interval === "function" ? interval(host) : interval,
          hostIntervals.get(host) ?? 0,
        );
        if (gap > 0) {
          const now = Date.now();
          const start = Math.max(now, state.nextStart);
          state.nextStart = start + gap;
          if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
        }
        return task();
      });
    },
    setLimits(limits) {
      if (limits.perHostConcurrency !== undefined) {
        perHost = limits.perHostConcurrency;
        for (const h of hosts.values()) h.queue.concurrency = limits.perHostConcurrency;
      }
      if (limits.minHostIntervalMs !== undefined) interval = limits.minHostIntervalMs;
    },
    setHostInterval(rawHost, ms) {
      const host = keyOf(rawHost);
      if (ms && ms > 0) hostIntervals.set(host, ms);
      else hostIntervals.delete(host);
    },
  };
}

interface HttpOptions {
  fetch?: typeof fetch;
  userAgent?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Shared per-host limiter. Pass one instance to every client that should share host limits.
   * When set, it wins: perHostConcurrency and minHostIntervalMs are ignored.
   * Default: a private limiter built from perHostConcurrency / minHostIntervalMs.
   */
  limiter?: HostLimiter;
  /**
   * Fails requests fast to a host that keeps refusing us (see `createHostBreaker`). Default: one breaker per
   * limiter, so clients that share a limiter share it. Pass one to share it across limiters.
   */
  breaker?: HostBreaker;
  /** Only used when no `limiter` is passed. */
  perHostConcurrency?: number;
  /** Only used when no `limiter` is passed. Gates new requests; retries (ky) run inside the slot without this gap. */
  minHostIntervalMs?: number;
  maxResponseBytes?: number;
  /**
   * Time allowed for reading the body, after the headers arrived. ky's `timeoutMs` covers headers only, so
   * a host that sends headers and then trickles the body would otherwise hold the request open. Default: timeoutMs.
   */
  bodyTimeoutMs?: number;
  /** Hostnames (or "*.suffix" patterns) requests may reach. Empty blocks everything. */
  allowedHosts: string[];
  signal?: AbortSignal;
  /** Override backoff (tests). Receives the 1-based retry attempt. */
  retryDelay?: (attempt: number) => number;
  onRequest?: () => void;
  /**
   * Time accounting, for measuring where a request's wall time goes. `limiter`: waited in the host limiter for a
   * slot or a start gap. `retry`: slept on Retry-After or backoff after a failed HTTP response (a retry after a
   * network error is not counted). `bytes`: body characters received.
   */
  onWait?: (kind: "limiter" | "retry", ms: number) => void;
  onBytes?: (n: number) => void;
}

/**
 * Backoff before retry `attempt` (1-based): exponential from 1s, capped at 30s, with equal jitter so
 * a retry never lands sooner than half its slot. Full jitter could retry almost at once after a 429.
 */
/** The start of the error a body read raises when it stalls past `bodyTimeoutMs`; `request` retries it. */
const STALLED = "Response body not read within";

export function backoffMs(attempt: number, random = Math.random): number {
  const slot = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return slot / 2 + random() * (slot / 2);
}

export function hostAllowed(hostname: string, patterns: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return patterns.some((raw) => {
    const p = raw.toLowerCase();
    return p.startsWith("*.") ? host.endsWith(p.slice(1)) && host.length >= p.length : host === p;
  });
}

/**
 * Whether a URL hostname is an IP address rather than a name. Sources are always named hosts on an allowlist, so an
 * address (private or public, IPv4 or bracketed IPv6) is refused outright and no private network can be reached by
 * naming it. The URL parser has already normalized `0x7f.1` and similar spellings to dotted decimal.
 */
export const isAddressLiteral = (hostname: string): boolean =>
  hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(hostname);

/**
 * Reads the body up to `max` bytes, within `timeoutMs`. On either limit the body stream is cancelled, which
 * releases the connection, so a stalled or oversized body cannot hold memory or a socket.
 */
async function readCapped(
  response: Response,
  max: number,
  url: string,
  timeoutMs: number,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max)
    throw new HttpError("blocked", `Response exceeds ${max} bytes`, url, response.status);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject before cancelling: cancelling settles the pending read as done, which must not win the race.
      reject(new HttpError("network", `${STALLED} ${timeoutMs} ms`, url, response.status));
      reader.cancel().catch(() => {});
    }, timeoutMs);
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), expired]);
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        throw new HttpError("blocked", `Response exceeds ${max} bytes`, url, response.status);
      }
      chunks.push(value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return new TextDecoder().decode(
    await new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer(),
  );
}

const etagOf = (response: Response) => {
  const etag = response.headers.get("etag");
  return etag ? { etag } : {};
};

export function createHttp(options: HttpOptions): Http {
  const maxBytes = options.maxResponseBytes ?? 64 * 1024 * 1024;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? options.timeoutMs ?? 30_000;
  const limiter =
    options.limiter ??
    createHostLimiter({
      perHostConcurrency: options.perHostConcurrency,
      minHostIntervalMs: options.minHostIntervalMs,
    });
  const breaker = options.breaker ?? breakerFor(limiter);
  const client = ky.create({
    fetch: options.fetch,
    timeout: options.timeoutMs ?? 30_000,
    redirect: "manual",
    headers: {
      "user-agent": options.userAgent ?? "TalloBot/0.1 (+https://tallo.nandan.fyi)",
      accept: "application/json, text/plain;q=0.9, */*;q=0.5",
      // Node/undici defaults to `accept-language: *`, which some Workday tenants answer with 500.
      "accept-language": "en-US,en;q=0.9",
    },
    // Retries run inside the single limiter.run task: a backing-off request keeps its per-host
    // slot (polite under 429s), but a retry does not wait for minHostIntervalMs.
    retry: {
      limit: options.maxRetries ?? 3,
      methods: ["get", "post"],
      statusCodes: [408, 429, 500, 502, 503, 504],
      // ky truncates a server's Retry-After to this cap and would retry early; a longer one trips the breaker in
      // `afterResponse` first, so the retry is refused instead. Wait up to two minutes inline when asked.
      maxRetryAfter: INLINE_RETRY_AFTER_MS,
      // A timed-out request is a slow host, not a dead one: retry it like a 5xx.
      retryOnTimeout: true,
      delay: options.retryDelay ?? backoffMs,
      // Plain fetch failures (DNS, reset, offline) surface as TypeError; retry them too. A 429 gets at most one
      // inline retry so the breaker sees every refusal instead of hammering the host through ky's retry budget.
      shouldRetry: ({ error, retryCount }) => {
        if (error instanceof HTTPError && error.response.status === 429) return retryCount <= 1;
        return error instanceof TypeError ? true : undefined;
      },
    },
  });

  function check(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new HttpError("blocked", "Invalid URL", raw);
    }
    if (url.protocol !== "https:") throw new HttpError("blocked", "Only https is allowed", raw);
    if (url.username || url.password) throw new HttpError("blocked", "Credentials in URL", raw);
    if (isAddressLiteral(url.hostname) || !hostAllowed(url.hostname, options.allowedHosts)) {
      throw new HttpError("blocked", `Host not allowed: ${url.hostname}`, raw);
    }
    return url;
  }

  async function requestOnce(
    method: "GET" | "POST",
    raw: string,
    body: Json | undefined,
    init?: HttpInit,
  ): Promise<HttpResponse<string>> {
    let url = check(raw);
    let verb = method;
    let payload = body;
    for (let hops = 0; hops <= 5; hops++) {
      options.signal?.throwIfAborted();
      try {
        const queuedAt = Date.now();
        // Set when a failed response arrives; the next retry hook measures the sleep since then.
        let failedAt = 0;
        const key = podKey(url.hostname);
        // Fail fast before waiting in the host queue (a long gap or a detail backlog): a held breaker must not
        // make thousands of queued requests each wait out the interval only to be refused at the slot.
        const gate = breaker.state(key);
        if (gate.openMs > 0)
          throw new HttpError(
            "blocked",
            `${key} is refusing requests (403/429); not asking again for ${Math.ceil(gate.openMs / 1000)} s`,
            url.href,
            0,
            gate.openMs,
            key,
            true,
          );
        if (gate.probing)
          throw new HttpError(
            "blocked",
            `${key} is being probed after a cooldown`,
            url.href,
            0,
            5_000,
            key,
            true,
          );
        const response = await limiter.run(url.hostname, async () => {
          // Checked at the start of the slot, so requests that queued before the breaker opened fail fast too,
          // and a refused request does not count as a request made.
          breaker.admit(key, url.href);
          options.onWait?.("limiter", Date.now() - queuedAt);
          options.onRequest?.();
          try {
            const answer = await client(url, {
              hooks: {
                afterResponse: [
                  ({ response: r }: { response: Response }) => {
                    if (!r.ok) failedAt = Date.now();
                    // ky runs this hook for every answer, including the ones it retries inline.
                    const cfMitigated = r.headers.has("cf-mitigated");
                    breaker.report(key, r.status, {
                      cfMitigated,
                      retryAfterMs: parseRetryAfter(r.headers.get("retry-after")),
                    });
                    // The answer that trips the breaker is reported as a blocked error, so the caller sees the host
                    // and cooldown and ky never retries into an open breaker. A 2xx still resolves normally even if
                    // another request opened the breaker while this one was in flight.
                    if ((!r.ok || cfMitigated) && breaker.openFor(key) > 0)
                      breaker.admit(key, url.href);
                  },
                ],
                beforeRetry: [
                  ({ error }: { error: unknown }) => {
                    if (failedAt) options.onWait?.("retry", Date.now() - failedAt);
                    failedAt = 0;
                    // A failed network/timeout attempt has no response; report it before admits/retries so a
                    // probe that never reached the host clears its probing flag instead of wedging the breaker.
                    if (
                      isNetworkError(error) ||
                      isTimeoutError(error) ||
                      error instanceof TypeError
                    )
                      breaker.report(key, 0);
                    // Do not retry into a host whose breaker is open (or use a retry as the probe).
                    breaker.admit(key, url.href);
                  },
                ],
              },
              method: verb,
              ...(payload === undefined ? {} : { json: payload }),
              ...(init?.headers ? { headers: init.headers } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
              throwHttpErrors: (status) =>
                !(status >= 300 && status < 400) && !init?.okStatuses?.includes(status),
            });
            return answer;
          } catch (error) {
            // Responses are reported in afterResponse; only an answer-less failure (network, timeout) reports 0.
            if (!(error instanceof HttpError) && !(error instanceof HTTPError))
              breaker.report(key, 0);
            throw error;
          }
        });
        // A 304 is the answer to a conditional request, not a redirect; only when the caller allows it.
        if (response.status === 304 && init?.okStatuses?.includes(304)) {
          await response.body?.cancel();
          return { status: 304, url: url.href, data: "", ...etagOf(response) };
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          // Oracle Cloud's unplanned-outage page is a 302 with no Location and this header.
          const outage = response.headers.get("x-oracle-rats-data") === "unplanned-outage";
          await response.body?.cancel();
          if (!location)
            throw new HttpError(
              "http",
              outage
                ? "Oracle Cloud is in an unplanned outage (302 without Location)"
                : "Redirect without location",
              url.href,
              response.status,
              undefined,
              undefined,
              false,
              true,
            );
          const target = new URL(location, url);
          if (!hostAllowed(target.hostname, options.allowedHosts)) {
            throw new HttpError(
              "redirect",
              `Redirected to a host outside the allowlist: ${target.hostname}`,
              url.href,
              response.status,
            );
          }
          url = check(target.href);
          verb = "GET";
          payload = undefined;
          continue;
        }
        if (response.ok || init?.okStatuses?.includes(response.status)) {
          const data = await readCapped(response, maxBytes, url.href, bodyTimeoutMs);
          options.onBytes?.(data.length);
          return { status: response.status, url: url.href, data, ...etagOf(response) };
        }
        await response.body?.cancel();
        throw new HttpError(
          "http",
          `HTTP ${response.status}`,
          url.href,
          response.status,
          parseRetryAfter(response.headers.get("retry-after")),
        );
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error instanceof HTTPError)
          throw new HttpError(
            "http",
            error.message,
            url.href,
            error.response.status,
            parseRetryAfter(error.response.headers.get("retry-after")),
          );
        throw new HttpError(
          "network",
          error instanceof Error ? error.message : String(error),
          url.href,
        );
      }
    }
    throw new HttpError("blocked", "Too many redirects", raw);
  }

  /**
   * `requestOnce`, and once more after a body that stalled past `bodyTimeoutMs`. ky retries a header timeout like a
   * 5xx, but the body is read after ky returns, so a stall (a 200 whose body trickles) is retried here. One extra
   * attempt only: each attempt carries ky's own retries. Callers' POSTs are read-only searches, safe to resend.
   */
  async function request(
    method: "GET" | "POST",
    raw: string,
    body: Json | undefined,
    init?: HttpInit,
  ): Promise<HttpResponse<string>> {
    try {
      return await requestOnce(method, raw, body, init);
    } catch (error) {
      const stalled =
        error instanceof HttpError && error.kind === "network" && error.message.startsWith(STALLED);
      if (!stalled || (options.maxRetries ?? 3) === 0) throw error;
      options.signal?.throwIfAborted();
      const started = Date.now();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(options.signal?.reason);
        };
        const timer = setTimeout(
          () => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve();
          },
          (options.retryDelay ?? backoffMs)(1),
        );
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      options.onWait?.("retry", Date.now() - started);
      return requestOnce(method, raw, body, init);
    }
  }

  function parse(res: HttpResponse<string>): HttpResponse<Json> {
    if (res.data === "") return { ...res, data: null };
    try {
      return { ...res, data: JSON.parse(res.data) as Json };
    } catch {
      throw new HttpError("schema", "Invalid JSON", res.url, res.status);
    }
  }

  return {
    getJson: async (url, init) => parse(await request("GET", url, undefined, init)),
    postJson: async (url, body, init) => parse(await request("POST", url, body, init)),
    getText: (url, init) => request("GET", url, undefined, init),
  };
}

/** HTTP Retry-After accepts either seconds or an HTTP date. */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** One retry decision shared by board orchestration and persisted collection issues. */
export function failureOf(error: unknown): {
  retryable: boolean;
  status?: number;
  retryAfterMs?: number;
  host?: string;
  breaker?: true;
} {
  const rawStatus = error instanceof HttpError ? error.status : isHTTPErrorStatus(error);
  const status =
    rawStatus !== undefined && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const headers = (error as { response?: { headers?: Headers } } | null)?.response?.headers;
  const retryAfterMs =
    error instanceof HttpError
      ? error.retryAfterMs
      : parseRetryAfter(headers?.get?.("retry-after"));
  const network =
    error instanceof HttpError
      ? error.kind === "network"
      : isNetworkError(error) ||
        isTimeoutError(error) ||
        (error instanceof TypeError && error.message === "fetch failed");
  const host = error instanceof HttpError ? error.host : undefined;
  const breaker = error instanceof HttpError && error.breaker ? true : undefined;
  const explicit = error instanceof HttpError ? error.retryable : undefined;
  return {
    retryable:
      explicit ??
      (network ||
        status === 408 ||
        status === 409 ||
        status === 429 ||
        (status !== undefined && status >= 500)),
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(host ? { host } : {}),
    ...(breaker ? { breaker } : {}),
  };
}

function isHTTPErrorStatus(error: unknown): number | undefined {
  // Also accepts error-shaped test adapters; production ky errors carry response.status.
  const response = (error as { response?: { status?: unknown } } | null)?.response;
  return typeof response?.status === "number" ? response.status : undefined;
}
