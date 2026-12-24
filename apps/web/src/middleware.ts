import { defineMiddleware } from "astro:middleware";
import { edgeCache } from "@/lib/api";
import { STATUS_PATH, serveStatusPage } from "@/lib/status-cache";

export const onRequest = defineMiddleware(async (context, next) => {
  if (context.url.pathname !== STATUS_PATH || context.request.method !== "GET") return next();
  return serveStatusPage(edgeCache(), next);
});
