import { jobFactsSchema } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import {
  excerpt,
  GunzipLimitError,
  gunzip,
  gzip,
  htmlToText,
  prepareJob,
  sourceLocation,
} from "../src/index.ts";

describe("gunzip limit", () => {
  it("inflates within the limit, and refuses output that would pass it", async () => {
    // Zeros compress to almost nothing: a small input that inflates to a megabyte is the bomb shape.
    const packed = await gzip(new Uint8Array(1_000_000));
    expect(packed.byteLength).toBeLessThan(10_000);
    expect((await gunzip(packed, 1_000_000)).byteLength).toBe(1_000_000);
    await expect(gunzip(packed, 999_999)).rejects.toBeInstanceOf(GunzipLimitError);
  });
});

describe("htmlToText", () => {
  it("handles escaped Greenhouse HTML only when the source option says so", () => {
    const input =
      "&lt;p&gt;Hi &amp;amp; welcome&lt;/p&gt;&lt;ul&gt;&lt;li&gt;One&lt;/li&gt;&lt;li&gt;Two&lt;/li&gt;&lt;/ul&gt;";
    const text = htmlToText(input, { decodeEntities: true });
    expect(text).toContain("Hi & welcome");
    expect(text).toMatch(/- One\n- Two/);
    expect(text).not.toContain("<");
    // Without the explicit option the escaped markup is not decoded into elements.
    expect(htmlToText(input)).not.toBe(text);
  });
  it("drops scripts and link targets", () => {
    expect(
      htmlToText('<p>See <a href="https://x.test">the docs</a></p><script>alert(1)</script>'),
    ).toBe("See the docs");
  });
});

describe("excerpt", () => {
  it("never cuts a surrogate pair in half", () => {
    const cut = excerpt(`${"a".repeat(8)}😀${"b".repeat(20)}`, 10);
    expect(cut).toBe(`${"a".repeat(8)}…`);
    expect(cut).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe("sourceLocation", () => {
  it("turns a stated alpha-3 code or country-name variant into alpha-2 through the ISO tables only", () => {
    const code = (country: string) => sourceLocation("x", { country }).countryCode;
    expect(code("GBR")).toBe("GB");
    expect(code("IND")).toBe("IN");
    expect(code("Viet Nam")).toBe("VN");
    expect(code("Laos")).toBe("LA");
    // A trailing dot is stripped before the lookup, so dotted abbreviations resolve with or without it.
    for (const us of ["U.S.", "U.S", "U.S.A.", "U.S.A"]) expect(code(us)).toBe("US");
    expect(code("U.K.")).toBe("GB");
    expect(code("Italia")).toBe("IT");
    expect(code("Korea (Republic of)")).toBe("KR");
    expect(code("Bosnia & Herzegovina")).toBe("BA");
    expect(code("Taiwan, China")).toBe("TW");
    // Regions and misspellings are not countries: nothing is guessed.
    expect(code("European Union")).toBeUndefined();
    expect(code("United Kingdon")).toBeUndefined();
    expect(code("Remote")).toBeUndefined();
    expect(code("ZZZ")).toBeUndefined();
  });
  it("never reads city, region, country or remote out of the text", () => {
    for (const text of [
      "Austin, TX",
      "Remote - USA",
      "Tokyo, Japan",
      "Remote",
      "Joliet,IL 60436",
    ]) {
      expect(sourceLocation(text)).toEqual({ text });
    }
  });
  it("keeps the source's own structured fields as given", () => {
    expect(
      sourceLocation("Austin", {
        city: "Austin",
        region: "Texas",
        countryCode: "US",
        remote: false,
      }),
    ).toEqual({
      text: "Austin",
      city: "Austin",
      region: "Texas",
      countryCode: "US",
      remote: false,
    });
  });
  it("turns a structured country name into a code only through the ISO tables", () => {
    expect(sourceLocation("Berlin", { country: "Germany" }).countryCode).toBe("DE");
    expect(sourceLocation("NYC", { country: "United States" }).countryCode).toBe("US");
    expect(sourceLocation("London", { country: "UK" }).countryCode).toBe("GB");
    expect(sourceLocation("Nowhere", { country: "Narnia" }).countryCode).toBeUndefined();
  });
  it("normalizes a countryCode hint like a name and drops an invalid raw code", () => {
    for (const raw of ["uk", "UK", "U.K."]) {
      expect(sourceLocation("x", { countryCode: raw }).countryCode).toBe("GB");
    }
    expect(sourceLocation("x", { countryCode: "us" }).countryCode).toBe("US");
    expect(sourceLocation("x", { countryCode: "usa" }).countryCode).toBe("US");
    // Non-ISO codes are not kept from the spread hints.
    expect(sourceLocation("x", { countryCode: "ZZ" })).toEqual({ text: "x" });
    expect(sourceLocation("x", { countryCode: "ZZ" })).not.toHaveProperty("countryCode");
    // An invalid code falls back to the stated country name; a valid code wins over it.
    expect(sourceLocation("x", { countryCode: "ZZ", country: "Germany" }).countryCode).toBe("DE");
    expect(sourceLocation("x", { countryCode: "uk", country: "Germany" }).countryCode).toBe("GB");
  });
  it("collapses whitespace in the text", () => {
    expect(sourceLocation("  Austin,\n  TX ").text).toBe("Austin, TX");
  });
});

describe("prepareJob", () => {
  const source = { id: "x:y", platform: "x", key: "y", company: "Y", params: {} };
  const job = {
    postingId: "1",
    title: "Software Engineer",
    description: "Build things. 3+ years of experience. $100,000 - $120,000 per year.",
    locations: [{ text: "Austin, TX", primary: true }],
    compensation: [],
    experience: [],
    extras: {},
  };
  it("parses only explicit ISO dates and rejects impossible calendar dates", async () => {
    const bad = await prepareJob({ ...job, postedAt: "2026-02-30" }, source, "a".repeat(64));
    expect(bad.facts.postedAt).toBeNull();
    const good = await prepareJob(
      { ...job, postedAt: "2026-11-19T01:04:59.000+0000" },
      source,
      "a".repeat(64),
    );
    expect(good.facts.postedAt).toBe(Math.floor(Date.UTC(2026, 10, 19, 1, 4, 59) / 1000));
  });
  it("keeps oversized source locations in facts while bounding indexed display fields", async () => {
    // Ashby alan supplied a list of cities as addressLocality. Greenhouse
    // bestversionmedia supplied sales prose as location.name.
    const city =
      "Paris, France; Bordeaux, France; Lyon, France; Marseille, France; Biarritz, France; Nantes, France; Annecy, France; Madrid, Spain; Barcelona, Spain";
    const locations = [
      {
        text: "Outside sales opportunity. ".repeat(25),
        city,
        region: "r".repeat(121),
        primary: true,
      },
    ];
    const prepared = await prepareJob({ ...job, locations }, source, "a".repeat(64));
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
    expect(prepared.facts.locationText).toHaveLength(500);
    expect(prepared.facts.locationText).toMatch(/…$/);
    expect(prepared.facts.city).toBeNull();
    expect(prepared.facts.region).toBeNull();
    expect(prepared.facts.facts.locations).toEqual(locations);
  });

  it.each([120, 121])(
    "keeps complete city and region names only within the %i-character boundary",
    async (length) => {
      const name = "x".repeat(length);
      const prepared = await prepareJob(
        { ...job, locations: [{ text: "A place", city: name, region: name }] },
        source,
        "a".repeat(64),
      );
      expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
      expect(prepared.facts.city).toBe(length === 120 ? name : null);
      expect(prepared.facts.region).toBe(length === 120 ? name : null);
    },
  );

  it.each([500, 501])(
    "bounds a %i-character location label without changing its stored evidence",
    async (length) => {
      const text = "x".repeat(length);
      const prepared = await prepareJob({ ...job, locations: [{ text }] }, source, "a".repeat(64));
      expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
      expect(prepared.facts.locationText).toHaveLength(500);
      if (length === 500) expect(prepared.facts.locationText).toBe(text);
      expect(prepared.facts.facts.locations).toEqual([{ text }]);
    },
  );

  it("stores only what the source stated: no derived flags, no text-parsed pay or experience", async () => {
    const prepared = await prepareJob(
      { ...job, locations: [{ text: "Remote - USA", primary: true }] },
      source,
      "a".repeat(64),
    );
    expect(prepared.facts).toMatchObject({ workMode: null, countryCode: null, city: null });
    expect(prepared.facts.facts).toMatchObject({ compensation: [], experience: [] });
    for (const removed of [
      "isUs",
      "isTech",
      "classifierVersion",
      "hidden",
      "salaryMinAnnual",
      "expMinYears",
    ]) {
      expect(prepared.facts).not.toHaveProperty(removed);
    }
  });

  it("keeps source compensation and experience losslessly, in their own interval", async () => {
    const compensation = [
      { min: 50, max: 60, currency: "USD", interval: "hour" as const, component: "base" as const },
    ];
    const experience = [{ min: 3, unit: "years" as const, kind: "required" as const }];
    const prepared = await prepareJob({ ...job, compensation, experience }, source, "a".repeat(64));
    expect(prepared.facts.facts).toMatchObject({ compensation, experience });
  });

  it("derives facts and round-trips the JD", async () => {
    const hash = "a".repeat(64);
    const a = await prepareJob(job, source, hash);
    expect(a.facts.sourceHash).toBe(hash);
    expect(a.facts).toMatchObject({ countryCode: null, title: "Software Engineer" });
    expect(new TextDecoder().decode(await gunzip(a.jd))).toBe(job.description);
    expect(
      (await prepareJob({ ...job, description: "Other text" }, source, hash)).facts.jdHash,
    ).not.toBe(a.facts.jdHash);
  });
});
