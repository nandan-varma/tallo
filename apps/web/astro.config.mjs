import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

export default defineConfig({
  output: "server",
  // No sessions or image transforms: no KV namespace or Images binding to provision.
  adapter: cloudflare({ imageService: "passthrough" }),
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
    define: { __STATUS_BUILD__: JSON.stringify(Date.now().toString(36)) },
  },
  session: false,
  security: { checkOrigin: true },
});
