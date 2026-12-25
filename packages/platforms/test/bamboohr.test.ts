import type { CollectContext, Json } from "@tallo/contracts";
import { obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { bamboohr, PostingGone, platformFor, SchemaError } from "../src/index.ts";
import { drain, fakeCtx, fixture, source } from "./helpers.ts";

describe("bamboohr", () => {
  const src = source("bamboohr", "cardinal");
  it("lists the single unpaged answer and maps list plus detail", async () => {
    const { ctx, urls } = fakeCtx(() => fixture("bamboohr-list"));
    const { items, result } = await drain(bamboohr.list(src, ctx));
    expect(urls).toEqual(["https://cardinal.bamboohr.com/careers/list"]);
    expect(items.map((i) => i.id)).toEqual(["48", "53"]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
    const job = bamboohr.map({ ...items[0]!, detail: obj(fixture("bamboohr-detail")).result }, src);
    expect(job.title).toBe("Offshore Cook");
    expect(job.url).toBe("https://cardinal.bamboohr.com/careers/48");
    expect(job.department).toBe("Culinary Offshore");
    expect(job.postedAt).toBe("2025-06-27");
    expect(job.locations[0]).toMatchObject({ city: "Alvin", region: "Texas", primary: true });
    // locationType "1": the careers page shows "Alvin, Texas (Remote)" for this posting.
    expect(job.workMode).toBe("remote");
    expect(job.description).toContain("offshore");
    // Pay is free text ("$14.50 and up DOE"): kept as stated, never typed.
    expect(job.compensation).toEqual([]);
    expect(job.extras).toMatchObject({ compensationText: "$14.50 and up DOE" });
  });
  it("maps a listing without detail", async () => {
    const { ctx } = fakeCtx(() => fixture("bamboohr-list"));
    const { items } = await drain(bamboohr.list(src, ctx));
    const job = bamboohr.map(items[1]!, src);
    expect(job.title).toBeTruthy();
    expect(job.description).toBe("");
  });
  it("reads locationType as the careers page shows it: 1 remote, 2 hybrid, 0 nothing stated", () => {
    const mode = (locationType: string, isRemote = false) =>
      bamboohr.map(
        { id: "1", listing: { jobOpeningName: "Role", locationType, isRemote }, detail: undefined },
        src,
      ).workMode;
    expect(mode("1")).toBe("remote");
    expect(mode("2")).toBe("hybrid");
    expect(mode("0")).toBeUndefined();
    expect(mode("7")).toBeUndefined();
    expect(mode("0", true)).toBe("remote");
  });
  it("never invents a Remote location text when the source states no place", () => {
    const job = bamboohr.map(
      { id: "1", listing: { jobOpeningName: "Remote Role", isRemote: true }, detail: undefined },
      src,
    );
    expect(job.workMode).toBe("remote");
    expect(job.locations).toEqual([]);
  });
  it("treats a posting the API no longer has (404) as gone, and other failures as failures", async () => {
    const failing = (status: number): CollectContext => ({
      http: {
        getJson: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
        postJson: async () => {
          throw new Error("unexpected postJson");
        },
        getText: async () => {
          throw new Error("unexpected getText");
        },
      },
      maxPostings: 1000,
      record() {},
    });
    const posting = { id: "999999999999", listing: {} };
    await expect(bamboohr.detail?.(src, posting, failing(404))).rejects.toBeInstanceOf(PostingGone);
    await expect(bamboohr.detail?.(src, posting, failing(500))).rejects.toThrow("HTTP 500");
  });
  it("reports an incomplete listing when the count disagrees", async () => {
    const list = obj(fixture("bamboohr-list"));
    const { ctx } = fakeCtx(() => ({ ...list, meta: { totalCount: 5 } }));
    const { result } = await drain(bamboohr.list(src, ctx));
    expect(result.complete).toBe(false);
  });
  it("accepts an existing board with no openings", async () => {
    const { ctx } = fakeCtx(() => ({ meta: { totalCount: 0 }, result: [] }));
    const { items, result } = await drain(bamboohr.list(src, ctx));
    expect(items).toHaveLength(0);
    expect(result.emptyIsAuthoritative).toBe(true);
  });
  it("throws SchemaError on unexpected shapes", async () => {
    for (const bad of [{}, { result: {} }, { result: [] }, "<html></html>"] as Json[]) {
      const { ctx } = fakeCtx(() => bad);
      await expect(drain(bamboohr.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
    }
  });
  it("rejects keys that are not a bare subdomain", () => {
    expect(() => platformFor(source("bamboohr", "evil.com/x"))).toThrow(/Invalid/);
  });
});
