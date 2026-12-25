import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  env: {
    API_URL: "http://api.test",
    API: undefined,
    PUBLIC_LIMIT: undefined,
    PUBLIC_HEAVY_LIMIT: undefined,
    PUBLIC_BURST_LIMIT: undefined,
  },
}));

import { decodeCursor, encodeCursor, LLMS_EXAMPLES } from "@tallo/contracts";
import { runSearch, SearchFailed } from "@/lib/api";
import { handlePublic } from "@/lib/public";
import {
  formatPay,
  offsetFrom,
  safeHref,
  searchHref,
  specFrom,
  splitList,
  valuesFrom,
} from "@/lib/search";

describe("splitList", () => {
  it("splits on commas, trims, drops entries shorter than two characters, and caps the count", () => {
    expect(splitList(" backend engineer , x, platform engineer ,", 8, 80)).toEqual([
      "backend engineer",
      "platform engineer",
    ]);
    expect(splitList("a1,b2,c3", 2, 80)).toEqual(["a1", "b2"]);
  });

  it("cuts each entry to the character limit", () => {
    expect(splitList("abcdefgh", 8, 4)).toEqual(["abcd"]);
  });
});

describe("specFrom", () => {
  it("is null without a title or a company to search for", () => {
    expect(
      specFrom({
        title: " , ",
        company: " , ",
        location: "Seattle",
        country: "",
        sort: "",
        postedWithin: "",
      }),
    ).toBeNull();
  });

  it("searches a company without inventing a title", () => {
    expect(
      specFrom({
        title: "",
        company: "Stripe",
        location: "",
        country: "",
        sort: "",
        postedWithin: "",
      }),
    ).toEqual({
      queries: [],
      companies: ["Stripe"],
    });
  });

  it("builds a spec from the title, and leaves out empty company and place lists", () => {
    expect(
      specFrom({
        title: "data engineer",
        company: "",
        location: "",
        country: "",
        sort: "",
        postedWithin: "",
      }),
    ).toEqual({
      queries: ["data engineer"],
    });
  });

  it("adds companies and places when they were typed", () => {
    expect(
      specFrom({
        title: "data engineer",
        company: "Stripe, Airbnb",
        location: "Seattle, remote",
        country: "",
        sort: "",
        postedWithin: "",
      }),
    ).toEqual({
      queries: ["data engineer"],
      companies: ["Stripe", "Airbnb"],
      locations: ["Seattle", "remote"],
    });
  });
});

describe("valuesFrom and offsetFrom", () => {
  it("reads the fields, capped in length, and joins repeated values", () => {
    const params = new URLSearchParams({ title: "x".repeat(400), company: "Stripe" });
    expect(valuesFrom(params)).toEqual({
      title: "x".repeat(300),
      company: "Stripe",
      location: "",
      country: "",
      sort: "",
      postedWithin: "",
    });
    const repeated = new URLSearchParams("title=data+engineer&title=platform+engineer&country=us");
    expect(valuesFrom(repeated)).toMatchObject({
      title: "data engineer, platform engineer",
      country: "us",
    });
  });

  it("takes a known sort and a date window inside the API's range only", () => {
    expect(valuesFrom(new URLSearchParams("sort=recent"))).toMatchObject({ sort: "recent" });
    expect(valuesFrom(new URLSearchParams("sort=bogus"))).toMatchObject({ sort: "" });
    expect(valuesFrom(new URLSearchParams("postedWithin=30"))).toMatchObject({
      postedWithin: "30",
    });
    expect(valuesFrom(new URLSearchParams("postedWithin=400"))).toMatchObject({ postedWithin: "" });
  });

  it("reads the offset as a whole number clamped to the results cap", () => {
    expect(offsetFrom(new URLSearchParams("offset=40"))).toBe(40);
    expect(offsetFrom(new URLSearchParams("offset=-5"))).toBe(0);
    expect(offsetFrom(new URLSearchParams("offset=abc"))).toBe(0);
    expect(offsetFrom(new URLSearchParams("offset=99999"))).toBe(299);
    expect(offsetFrom(new URLSearchParams())).toBe(0);
  });
});

describe("searchHref", () => {
  it("leaves out empty fields and the first page", () => {
    expect(
      searchHref({
        title: "data engineer",
        company: "",
        location: "",
        country: "",
        sort: "",
        postedWithin: "",
      }),
    ).toBe("/?title=data+engineer");
    expect(
      searchHref({ title: "", company: "", location: "", country: "", sort: "", postedWithin: "" }),
    ).toBe("/");
  });

  it("carries the offset of a later page", () => {
    expect(
      searchHref(
        {
          title: "data engineer",
          company: "",
          location: "Seattle",
          country: "",
          sort: "",
          postedWithin: "",
        },
        20,
      ),
    ).toBe("/?title=data+engineer&location=Seattle&offset=20");
  });
});

describe("safeHref", () => {
  it("passes web links only", () => {
    expect(safeHref("https://boards.example.com/apply/1")).toBe(
      "https://boards.example.com/apply/1",
    );
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("/relative")).toBeNull();
    expect(safeHref(null)).toBeNull();
  });
});

describe("runSearch", () => {
  afterEach(() => vi.unstubAllGlobals());

  const apiPage = (results: unknown[], next: string | null) =>
    Response.json({
      apiVersion: "2",
      results,
      count: results.length,
      next,
      hasMore: next !== null,
      capped: false,
      expandedLocations: [],
      remote: false,
      excludedNoCountry: null,
      asOf: "2026-11-21T00:00:00.000Z",
      note: "",
    });

  it("asks the API for one page of results without any token", async () => {
    const fetchMock = vi.fn(async () => apiPage([], null));
    vi.stubGlobal("fetch", fetchMock);

    const page = await runSearch({ queries: ["data engineer"], locations: ["remote"] }, 0);

    expect(page).toMatchObject({ hits: [], nextOffset: null, count: 0, hasMore: false });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(url).toBe("http://api.test/v1/search?limit=20&location=remote&title=data+engineer");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  });

  it("puts a cursor for the page on the URL, built for this query, and reads the next offset", async () => {
    const hit = LLMS_EXAMPLES.search.results[0]!;
    const fetchMock = vi.fn(async () =>
      apiPage(
        Array.from({ length: 20 }, () => hit),
        "next",
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const page = await runSearch({ queries: ["data engineer"] }, 20);

    expect(page.nextOffset).toBe(40);
    expect(page.hits).toHaveLength(20);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const cursor = encodeCursor(
      { title: ["data engineer"], company: [], location: [], country: [], sort: "relevance" },
      20,
    );
    expect(new URL(url).searchParams.get("cursor")).toBe(cursor);
  });

  it("binds the cursor to uppercased country codes, as the API checks it", async () => {
    const fetchMock = vi.fn(async () => apiPage([LLMS_EXAMPLES.search.results[0]!], null));
    vi.stubGlobal("fetch", fetchMock);

    await runSearch({ queries: ["data engineer"], countries: ["us"] }, 20);

    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const cursor = encodeCursor(
      { title: ["data engineer"], company: [], location: [], country: ["US"], sort: "relevance" },
      20,
    );
    expect(new URL(url).searchParams.get("cursor")).toBe(cursor);
  });

  it("binds the cursor to the normalized query the API receives, whatever the typed case and order", async () => {
    const fetchMock = vi.fn(async () => apiPage([LLMS_EXAMPLES.search.results[0]!], null));
    vi.stubGlobal("fetch", fetchMock);

    await runSearch(
      {
        queries: ["Software Engineer", "Data  Engineer", "software engineer"],
        companies: ["Stripe"],
        locations: ["New York", "Remote"],
        countries: ["us", "ca"],
        postedWithin: 14,
        sort: "recent",
      },
      20,
    );

    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const sent = new URL(url).searchParams;
    const query = {
      title: sent.getAll("title"),
      company: sent.getAll("company"),
      location: sent.getAll("location"),
      country: sent.getAll("country"),
      postedWithin: 14,
      sort: "recent" as const,
    };
    expect(query.title).toEqual(["data engineer", "software engineer"]);
    expect(decodeCursor(sent.get("cursor") ?? "", query)).toBe(20);
  });

  it("serves a repeat search from the edge cache, without calling the API", async () => {
    const stored = new Map<string, Response>();
    const cache = {
      match: async (request: Request) => stored.get(request.url)?.clone(),
      put: async (request: Request, response: Response) => void stored.set(request.url, response),
    };
    const upstream = vi.fn(async () => apiPage([], null));

    await runSearch({ queries: ["data engineer"] }, 0, { upstream, cache });
    await runSearch({ queries: ["data engineer"] }, 0, { upstream, cache });

    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("shares the edge cache with the public proxy, whatever the parameter order", async () => {
    const stored = new Map<string, Response>();
    const cache = {
      match: async (request: Request) => stored.get(request.url)?.clone(),
      put: async (request: Request, response: Response) => void stored.set(request.url, response),
    };
    const searchUpstream = vi.fn(async () => apiPage([], null));
    const proxyUpstream = vi.fn(async () => apiPage([], null));

    await runSearch({ queries: ["data engineer"], locations: ["remote"] }, 0, {
      upstream: searchUpstream,
      cache,
    });
    const response = await handlePublic(
      new Request(
        "https://tallo.nandan.fyi/v1/search?location=remote&limit=20&title=data+engineer",
      ),
      { upstream: proxyUpstream, cache },
    );

    expect(response.status).toBe(200);
    expect(proxyUpstream).not.toHaveBeenCalled();
  });

  it("throws on a failed answer, so the page shows its message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 503 })),
    );
    await expect(runSearch({ queries: ["data engineer"] }, 0)).rejects.toThrow(
      "API 503 for /v1/search",
    );
  });

  it("carries the API's status and explanation when it refuses the search", async () => {
    const refusal = {
      error: { code: "invalid_parameter", message: "title: use letters or digits.", hint: "" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(refusal, { status: 400 })),
    );
    const error = await runSearch({ queries: ["--"] }, 0).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SearchFailed);
    expect(error).toMatchObject({ status: 400, message: "title: use letters or digits." });
  });
});

it("rejects malformed upstream search responses", async () => {
  await expect(
    runSearch({ queries: ["engineer"] }, 0, {
      upstream: async () => Response.json({ results: [] }),
    }),
  ).rejects.toThrow();
});

it("formats ranges and one-sided structured compensation without parsing prose", () => {
  const band = { currency: "USD", interval: "year" as const, component: "base" as const };
  expect(formatPay([{ ...band, min: 150000, max: 180000 }])).toBe("USD 150,000–180,000 a year");
  expect(formatPay([{ ...band, min: 150000 }])).toBe("USD 150,000+ a year");
  expect(formatPay([{ ...band, max: 180000 }])).toBe("USD up to 180,000 a year");
});
