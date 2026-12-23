import { PUBLIC_ORIGIN } from "@tallo/contracts";

// Static: built once, served as a file.
export const prerender = true;

const urls = ["/", "/status"];
const sitemap = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...urls.map((path) => `  <url><loc>${PUBLIC_ORIGIN}${path}</loc></url>`),
  "</urlset>",
  "",
].join("\n");

export const GET = () =>
  new Response(sitemap, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
