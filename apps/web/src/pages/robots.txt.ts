import { PUBLIC_ORIGIN } from "@tallo/contracts";

// Static: built once, served as a file.
export const prerender = true;

const robots = [
  "User-agent: *",
  "Allow: /$",
  "Allow: /status",
  "Allow: /llms.txt",
  "Disallow: /v1/",
  "Disallow: /*?",
  "",
  `Sitemap: ${PUBLIC_ORIGIN}/sitemap.xml`,
  "",
].join("\n");

export const GET = () =>
  new Response(robots, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
