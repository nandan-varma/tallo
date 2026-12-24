// @vitest-environment jsdom
import type { SiteStats } from "@tallo/contracts";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StatusPage } from "@/components/StatusPage";
import type { EdgeCache } from "@/lib/public";
import { loadSiteStats } from "@/lib/site-stats";
import {
  STATUS_HTML_TTL_SECONDS,
  STATUS_PAGE_CACHE_CONTROL,
  serveStatusPage,
} from "@/lib/status-cache";
import { expectNoViolations } from "./a11y";

afterEach(cleanup);

const NOW = 1_800_000_000;
const stats: SiteStats = {
  asOf: NOW - 3600,
  catalogAsOf: NOW - 7200,
  collectedTotal: 1_900_000,
  openJobs: 612_345,
  employers: 8_100,
  boards: 8_791,
  platforms: 18,
  freshness: {
    listed1d: 8_100,
    listed7d: 8_000,
    listed14d: 8_700,
    newestRunAt: NOW - 120,
    added24h: 4_000,
    added7d: 31_000,
    closed7d: 27_000,
  },
  byPlatform: [
    { platform: "greenhouse", boards: 4000, open: 300_000 },
    { platform: "lever", boards: 900, open: 40_000 },
  ],
  topEmployers: [{ name: "Acme", open: 12_000 }],
  countries: { distinct: 80, top: [{ code: "US", share: 0.4 }] },
  mix: {
    remote: 0.05,
    hybrid: 0.1,
    onsite: 0.2,
    unstated: 0.65,
    payStated: 0.12,
    postedStated: 0.99,
    countryStated: 0.73,
  },
  health: {
    failing: 12,
    partial: 5,
    dead: 40,
    byPlatform: {
      greenhouse: { boards: 4000, listed1d: 3_950, listed7d: 3_960, failing: 8, partial: 3 },
      lever: { boards: 900, listed1d: 850, listed7d: 840, failing: 4, partial: 2 },
    },
  },
  history: [
    { day: NOW - 2 * 86400, openJobs: 600_000, added: 3_000 },
    { day: NOW - 86400, openJobs: 612_345, added: 4_000 },
  ],
};

describe("StatusPage", () => {
  it("shows catalog size, freshness, as-of times and compact platform health", async () => {
    const { container } = render(<StatusPage stats={stats} />);

    expect(screen.getByText("612,345")).toBeTruthy();
    expect(screen.getByText("8,791")).toBeTruthy();
    expect(screen.getByText("18")).toBeTruthy();
    expect(screen.getByText("8,100 of 8,791 boards")).toBeTruthy();
    expect(screen.getByText("8,000 of 8,791 boards")).toBeTruthy();
    expect(screen.getByText(/Snapshot/)).toBeTruthy();
    expect(screen.getByText(/Catalog counted/)).toBeTruthy();
    expect(screen.getByText(/Last collection run/)).toBeTruthy();
    expect(screen.getByText("within a day of this snapshot")).toBeTruthy();
    expect(screen.getAllByRole("progressbar")).toHaveLength(2);
    expect(screen.queryByText(/ago/)).toBeNull();
    expect(screen.queryByText(/Top employers/i)).toBeNull();
    expect(screen.queryByText(/Open jobs over time/i)).toBeNull();
    expect(screen.queryByText(/What postings state/i)).toBeNull();

    const table = screen.getByRole("table", { name: /seven-day listing share/i });
    const greenhouse = within(table).getByRole("row", { name: /greenhouse/ });
    expect(within(greenhouse).getByText("4,000")).toBeTruthy();
    expect(within(greenhouse).getByText("300,000")).toBeTruthy();
    expect(within(greenhouse).getByText("99%")).toBeTruthy();
    expect(
      within(greenhouse).getByText(/3,960 of 4,000 boards listed in the last 7 days/),
    ).toBeTruthy();
    expect(within(greenhouse).getByText("8")).toBeTruthy();
    expect(within(greenhouse).getByText("3")).toBeTruthy();
    expect(screen.getByText(/12 boards have recent failures; 5 have partial runs/)).toBeTruthy();
    await expectNoViolations(container);
  });

  it("shows a plain message when the snapshot is unavailable", async () => {
    const { container } = render(<StatusPage stats={null} />);
    expect(screen.getByRole("status").textContent).toContain("not available");
    await expectNoViolations(container);
  });

  it("handles an empty catalog and a snapshot without the new fields", async () => {
    const empty: SiteStats = {
      ...stats,
      openJobs: 0,
      boards: 0,
      platforms: 0,
      byPlatform: [],
      topEmployers: [],
      countries: { distinct: 0, top: [] },
      freshness: { ...stats.freshness, listed1d: 0, listed7d: 0, newestRunAt: null },
      health: { failing: 0, partial: 0, dead: 0, byPlatform: {} },
      history: [],
    };
    const { container, rerender } = render(<StatusPage stats={empty} />);
    expect(screen.getByText("No collection run yet")).toBeTruthy();
    expect(screen.getByText("No platforms yet.")).toBeTruthy();
    await expectNoViolations(container);

    rerender(
      <StatusPage
        stats={{
          ...stats,
          freshness: { ...stats.freshness, listed1d: undefined },
          health: { failing: 12, partial: 5, dead: 40, byPlatform: {} },
        }}
      />,
    );
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });
});

function memoryCache(): EdgeCache & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    async match(request) {
      return store.get(request.url)?.clone();
    },
    async put(request, response) {
      store.set(request.url, response);
    },
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body));

describe("loadSiteStats", () => {
  it("asks the API once and then serves the cached snapshot", async () => {
    const cache = memoryCache();
    const upstream = vi.fn(async () => json(stats));
    const now = () => stats.asOf + 60;

    expect(await loadSiteStats({ upstream, cache, now })).toEqual(stats);
    expect(await loadSiteStats({ upstream, cache, now })).toEqual(stats);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("refreshes after an hour, and serves the stale snapshot when the API is down", async () => {
    const cache = memoryCache();
    await loadSiteStats({ upstream: async () => json(stats), cache, now: () => stats.asOf });
    const later = () => stats.asOf + 3700;

    const down = vi.fn(async () => new Response("no", { status: 502 }));
    expect(await loadSiteStats({ upstream: down, cache, now: later })).toEqual(stats);
    expect(down).toHaveBeenCalledTimes(1);

    const throws = async () => {
      throw new Error("offline");
    };
    expect(await loadSiteStats({ upstream: throws, cache: memoryCache(), now: later })).toBeNull();
  });
});

it("does not render malformed cached or upstream snapshots as catalog facts", async () => {
  const cache = memoryCache();
  await cache.put(
    new Request("https://tallo.nandan.fyi/__site-stats"),
    Response.json({ asOf: 1, openJobs: "wrong" }),
  );
  expect(
    await loadSiteStats({
      cache,
      upstream: async () => Response.json({ asOf: 1, openJobs: "wrong" }),
    }),
  ).toBeNull();
});

describe("serveStatusPage", () => {
  it("serves a cached page without rendering or asking the API", async () => {
    const cache = memoryCache();
    await cache.put(
      new Request("https://tallo.nandan.fyi/__status-page/dev"),
      new Response("<html>cached</html>", {
        headers: { "content-type": "text/html", "cache-control": "public, max-age=43200" },
      }),
    );
    const next = vi.fn(async () => new Response("<html>fresh</html>"));

    const response = await serveStatusPage(cache, next);

    expect(await response.text()).toBe("<html>cached</html>");
    expect(response.headers.get("cache-control")).toBe(STATUS_PAGE_CACHE_CONTROL);
    expect(next).not.toHaveBeenCalled();
  });

  it("renders on a miss and stores the HTML at the edge", async () => {
    const cache = memoryCache();
    const next = vi.fn(
      async () =>
        new Response("<html>fresh</html>", {
          headers: { "content-type": "text/html", "cache-control": STATUS_PAGE_CACHE_CONTROL },
        }),
    );

    const response = await serveStatusPage(cache, next);
    expect(await response.text()).toBe("<html>fresh</html>");
    expect(next).toHaveBeenCalledTimes(1);
    const stored = [...cache.store.values()][0];
    expect(stored?.headers.get("cache-control")).toBe(`public, max-age=${STATUS_HTML_TTL_SECONDS}`);

    const second = await serveStatusPage(cache, next);
    expect(await second.text()).toBe("<html>fresh</html>");
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not cache an unavailable page, and works without a cache", async () => {
    const cache = memoryCache();
    const next = vi.fn(
      async () =>
        new Response("<html>unavailable</html>", {
          headers: { "content-type": "text/html", "cache-control": "no-store" },
        }),
    );
    expect((await serveStatusPage(cache, next)).status).toBe(200);
    expect((await serveStatusPage(cache, next)).status).toBe(200);
    expect(next).toHaveBeenCalledTimes(2);
    expect(cache.store.size).toBe(0);

    const noCache = vi.fn(async () => new Response("ok"));
    expect(await (await serveStatusPage(undefined, noCache)).text()).toBe("ok");
  });
});
