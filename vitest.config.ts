import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    alias: [
      {
        find: /^@\//,
        replacement: `${fileURLToPath(new URL("./apps/web/src", import.meta.url))}/`,
      },
    ],
  },
  test: {
    testTimeout: 20000,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: [
            "packages/*/test/**/*.test.ts",
            "apps/*/test/**/*.test.{ts,tsx}",
            "scripts/test/**/*.test.ts",
          ],
          exclude: ["apps/api/test/d1.test.ts"],
        },
      },
      {
        extends: true,
        test: { name: "d1", include: ["apps/api/test/d1.test.ts"] },
      },
      {
        extends: true,
        test: {
          name: "d1-db",
          include: ["packages/db/test/**/*.test.ts"],
          setupFiles: ["apps/api/test/db-d1-setup.ts"],
          env: { TALLO_TEST_DB: "d1" },
          // Local D1 (workerd) is slower than in-memory SQLite, especially when every project runs at once.
          testTimeout: 60_000,
        },
      },
    ],
  },
});
