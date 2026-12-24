import { prepareJob } from "@tallo/catalog";
import type { CollectContext, HttpInit, Json } from "@tallo/contracts";
import { arr, jobFactsSchema, obj } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { platformFor, SchemaError, tiktok } from "../src/index.ts";
import { IGNORED_FIELDS } from "../src/tiktok/index.ts";
import { uncoveredFields } from "./field-coverage.ts";
import { drain, fakeCtx, fixture, source } from "./helpers.ts";

const src = source("tiktok", "tiktok");
const rows = (): Json[] => arr(obj(obj(fixture("tiktok-list")).data).job_post_list);

const page = (count: number, ids: number[]) => ({
  code: 0,
  data: {
    count,
    job_post_list: ids.map((n) => ({
      id: String(7_000_000_000_000_000 + n),
      title: `Job ${n}`,
    })),
  },
});
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const offsetOf = (body?: Json): number => Number(obj(body).offset);

describe("tiktok", () => {
  it("lists the trimmed fixture untouched and sends the public supplier search body", async () => {
    const sent: { url: string; body?: Json; init?: HttpInit }[] = [];
    const http: CollectContext["http"] = {
      getJson: async () => {
        throw new Error("unexpected getJson");
      },
      postJson: async (url, body, init) => {
        sent.push({ url, body, ...(init ? { init } : {}) });
        return { status: 200, url, data: fixture("tiktok-list") };
      },
      getText: async () => {
        throw new Error("unexpected getText");
      },
    };
    const ctx: CollectContext = { http, maxPostings: 1_000_000, record: () => {} };
    const { items, result } = await drain(tiktok.list(src, ctx));
    expect(sent).toEqual([
      {
        url: "https://api.lifeattiktok.com/api/v1/public/supplier/search/job/posts",
        body: {
          recruitment_id_list: [],
          job_category_id_list: [],
          subject_id_list: [],
          location_code_list: [],
          keyword: "",
          limit: 200,
          offset: 0,
        },
        init: { headers: { "website-path": "tiktok" } },
      },
    ]);
    expect(items.map((item) => item.id)).toEqual(["7721999557722736949", "7202462007307192632"]);
    expect(items.map((item) => item.listing)).toEqual(rows());
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("pages by offset through the reported count", async () => {
    const ids = range(1, 251);
    const { ctx, urls } = fakeCtx((_url, body) => {
      const offset = offsetOf(body);
      return page(250, ids.slice(offset, offset + 200));
    });
    const { items, result } = await drain(tiktok.list(src, ctx));
    expect(urls).toHaveLength(2);
    expect(items).toHaveLength(250);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("accepts a real empty board", async () => {
    const { ctx } = fakeCtx(() => page(0, []));
    const { items, result } = await drain(tiktok.list(src, ctx));
    expect(items).toEqual([]);
    expect(result).toEqual({ complete: true, emptyIsAuthoritative: true });
  });

  it("is incomplete, never failed, when the count moves, rows repeat or a short page ends early", async () => {
    const moved = fakeCtx((_url, body) =>
      offsetOf(body) === 0 ? page(300, range(1, 201)) : page(301, range(201, 251)),
    );
    const m = await drain(tiktok.list(src, moved.ctx));
    expect(m.items).toHaveLength(250);
    expect(m.result.complete).toBe(false);
    expect(moved.issues.some((i) => i.code === "pagination")).toBe(true);

    const repeat = fakeCtx((_url, body) =>
      offsetOf(body) === 0 ? page(250, range(1, 201)) : page(250, range(199, 250)),
    );
    const r = await drain(tiktok.list(src, repeat.ctx));
    expect(r.result.complete).toBe(false);
    expect(repeat.issues.some((i) => /repeated/.test(i.message))).toBe(true);

    const short = fakeCtx((_url, body) => {
      const offset = offsetOf(body);
      return offset === 0 ? page(10, range(1, 6)) : page(10, range(6, 11));
    });
    const s = await drain(tiktok.list(src, short.ctx));
    expect(s.items).toHaveLength(10);
    expect(s.result.complete).toBe(false);
    expect(short.issues.some((i) => /short page/.test(i.message))).toBe(true);
  });

  it("is incomplete when the listing ends before the reported count", async () => {
    const { ctx, issues } = fakeCtx((_url, body) =>
      offsetOf(body) === 0 ? page(25, range(1, 11)) : page(25, []),
    );
    const { items, result } = await drain(tiktok.list(src, ctx));
    expect(items).toHaveLength(10);
    expect(result.complete).toBe(false);
    expect(issues.some((i) => /ended at offset/.test(i.message))).toBe(true);
  });

  it("throws on a non-zero code and malformed answers instead of treating them as empty", async () => {
    for (const body of [
      {},
      "nope",
      { code: 1, data: { count: 0, job_post_list: [] } },
      { code: 0, data: { job_post_list: [] } },
      { code: 0, data: { count: -1, job_post_list: [] } },
      { code: 0, data: { count: 1.5, job_post_list: [] } },
      { code: 0, data: { count: 1 } },
      { code: 0, data: { count: 1, job_post_list: [1] } },
      { code: 0, data: { count: 1, job_post_list: [{ id: "not-numeric" }] } },
      { code: 0, data: { count: 1, job_post_list: [{ title: "no id" }] } },
    ]) {
      const { ctx } = fakeCtx(() => body as Json);
      await expect(drain(tiktok.list(src, ctx))).rejects.toBeInstanceOf(SchemaError);
    }
  });

  it("stops at the posting budget", async () => {
    const { ctx, issues } = fakeCtx(() => page(500, range(1, 201)));
    const { items, result } = await drain(tiktok.list(src, { ...ctx, maxPostings: 3 }));
    expect(items).toHaveLength(3);
    expect(result.complete).toBe(false);
    expect(issues.some((i) => i.code === "budget")).toBe(true);
  });

  it("maps the structured fields, description and location chain", async () => {
    const listing = rows()[0] as Json;
    const job = tiktok.map({ id: "7721999557722736949", listing }, src);
    expect(job).toMatchObject({
      postingId: "7721999557722736949",
      title: "Business Analysis Project Intern (GBS ID) - 2027 Start",
      url: "https://lifeattiktok.com/search/7721999557722736949",
      applyUrl: "https://lifeattiktok.com/resume/7721999557722736949/apply",
      department: "Commerce ops",
      employmentType: "Intern",
      requisitionId: "A38593",
      compensation: [],
      experience: [],
    });
    expect(job.postedAt).toBeUndefined();
    expect(job.description).toContain("Global Business Solutions");
    expect(job.description).toContain("Minimum Qualification");
    expect(job.description).not.toMatch(/<[a-z]/i);
    expect(job.locations[0]).toMatchObject({
      text: "Jakarta, Jakarta Raya, Indonesia",
      city: "Jakarta",
      region: "Jakarta Raya",
      country: "Indonesia",
      primary: true,
    });
    const us = tiktok.map({ id: "7202462007307192632", listing: rows()[1] as Json }, src);
    expect(us.locations[0]).toMatchObject({
      text: "San Jose, California, United States of America",
      city: "San Jose",
      region: "California",
      country: "United States of America",
      countryCode: "US",
    });
    const prepared = await prepareJob(job, src, "a".repeat(64));
    expect(jobFactsSchema.safeParse(prepared.facts).success).toBe(true);
  });

  it("maps populated job_post_info pay and structured requirement fields", () => {
    const listing = {
      ...obj(rows()[0]),
      job_post_info: {
        min_salary: 1000,
        max_salary: 2000,
        currency: "USD",
        required_degree: "bachelor",
        experience: "3+ years",
        sequence: 1,
        min_level: 2,
        max_level: 4,
        highlight_list: ["fast growth"],
        job_post_object_value_list: [{ name: "shift", value: "day" }],
        expiry_time: "2027-01-31",
      },
      tag_list: ["engineering"],
      vacancies: 3,
      department_info: { name: "Commerce ops" },
      process_type: "A",
      channel_online_status: 1,
    };
    const job = tiktok.map({ id: "7721999557722736949", listing }, src);
    expect(job.compensation).toEqual([
      { min: 1000, max: 2000, currency: "USD", interval: "unknown", component: "unknown" },
    ]);
    expect(job.extras).toMatchObject({
      departmentParent: "Operations",
      jobSubject: "Project Intern",
      employmentTypeCode: "202",
      requiredDegree: "bachelor",
      experience: "3+ years",
      sequence: 1,
      minLevel: 2,
      maxLevel: 4,
      expiryTime: "2027-01-31",
      highlights: ["fast growth"],
      jobPostValues: [{ name: "shift", value: "day" }],
      vacancies: 3,
      tags: ["engineering"],
      processType: "A",
      channelOnlineStatus: 1,
      departmentInfo: { name: "Commerce ops" },
    });
  });

  it("only stores allowlisted structured keys and leaves unknown keys unread", () => {
    const base = obj(rows()[0]);
    const listing = {
      ...base,
      tag_list: [{ name: "tagged", recruiter: "recruiter@example.com" }],
      department_info: { name: "Commerce ops", contact: "secret" },
      job_post_info: {
        ...obj(base.job_post_info),
        highlight_list: ["fast", { name: "named", contact: "secret" }],
        job_post_object_value_list: [{ name: "shift", value: "day", contact: "secret" }],
      },
    };
    const job = tiktok.map({ id: "7721999557722736949", listing }, src);
    expect(job.extras).toMatchObject({
      tags: ["tagged"],
      departmentInfo: { name: "Commerce ops" },
      highlights: ["fast", "named"],
      jobPostValues: [{ name: "shift", value: "day" }],
    });
    expect(job.extras).not.toHaveProperty("recruiter");
    expect(job.extras).not.toHaveProperty("contact");
    const unread = uncoveredFields(
      tiktok,
      src,
      { id: "7721999557722736949", listing },
      IGNORED_FIELDS,
    );
    expect(unread).toEqual(
      expect.arrayContaining([
        "listing.tag_list[].recruiter",
        "listing.department_info.contact",
        "listing.job_post_info.highlight_list[].contact",
        "listing.job_post_info.job_post_object_value_list[].contact",
      ]),
    );
  });

  it("validates the single fixed source key", () => {
    expect(() => platformFor(source("tiktok", "other"))).toThrow(/tiktok/);
    expect(() => platformFor(src)).not.toThrow();
  });
});
