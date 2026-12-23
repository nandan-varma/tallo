import { PUBLIC_ORIGIN } from "@tallo/contracts";
import { describe, expect, it } from "vitest";
import { GET as robots } from "@/pages/robots.txt";
import { GET as sitemap } from "@/pages/sitemap.xml";

describe("robots.txt", () => {
  it("allows the pages, blocks the API and query URLs, and points at the sitemap", async () => {
    const response = robots();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    const lines = (await response.text()).trim().split("\n");
    expect(lines).toEqual([
      "User-agent: *",
      "Allow: /$",
      "Allow: /status",
      "Allow: /llms.txt",
      "Disallow: /v1/",
      "Disallow: /*?",
      "",
      `Sitemap: ${PUBLIC_ORIGIN}/sitemap.xml`,
    ]);
  });
});

describe("sitemap.xml", () => {
  it("lists the homepage and status with absolute URLs", async () => {
    const response = sitemap();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    const text = await response.text();
    expect(text).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(text).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(text).toContain(`<url><loc>${PUBLIC_ORIGIN}/</loc></url>`);
    expect(text).toContain(`<url><loc>${PUBLIC_ORIGIN}/status</loc></url>`);
    expect(text.match(/<url>/g)).toHaveLength(2);
  });
});
