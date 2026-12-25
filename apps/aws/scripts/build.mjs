import { mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const outRoot = resolve(repoRoot, "infra/aws/dist");

const entries = ["canary"];

await mkdir(outRoot, { recursive: true });
for (const name of entries) {
  const outfile = resolve(outRoot, name, "index.mjs");
  await mkdir(dirname(outfile), { recursive: true });
  await build({
    entryPoints: [resolve(here, "../src", `${name}.ts`)],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    // The Node.js Lambda runtime ships AWS SDK v3; bundling it would only grow the zip and the cold start.
    external: ["@aws-sdk/*"],
    minify: false,
    sourcemap: false,
    legalComments: "none",
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  });
  const info = await stat(outfile);
  console.log(`${name}: ${(info.size / 1024).toFixed(1)} KiB -> ${outfile}`);
}
