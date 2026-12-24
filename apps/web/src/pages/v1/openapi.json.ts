import { openApiDocument } from "@tallo/contracts";

// Static: the OpenAPI document depends only on the contract, so it is a prerendered asset (free, no Worker).
export const prerender = true;

export const GET = () =>
  new Response(JSON.stringify(openApiDocument()), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=3600, s-maxage=86400",
    },
  });
