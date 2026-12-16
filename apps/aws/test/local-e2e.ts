import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceConfig } from "@tallo/contracts";
import { platformFor } from "@tallo/platforms";
import { runCompaction } from "../src/compactor.ts";
import { runIdFor, utcDate } from "../src/keys.ts";
import { silentLogger } from "../src/logger.ts";
import type { ObjectStore } from "../src/object-store.ts";
import {
  handleMessage,
  type WorkerRuntime,
  type WorkerSummary,
  type WorkMessage,
} from "../src/worker.ts";
import { FakeIngest, MemoryStore } from "./helpers.ts";

class FilesystemObjects implements ObjectStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private pathOf(key: string): string {
    return join(this.root, key);
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    const file = this.pathOf(key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.pathOf(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const results: string[] = [];
    const walk = async (dir: string) => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else {
          const rel = full.slice(this.root.length + 1);
          if (rel.startsWith(prefix)) results.push(rel);
        }
      }
    };
    await walk(this.root);
    return results.sort();
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) {
      try {
        await rm(this.pathOf(key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const outputDir = resolve(process.argv[2] ?? join(repoRoot, "infra/aws/local-e2e-output"));

async function loadSource(platform: string, key: string): Promise<SourceConfig> {
  const entries = JSON.parse(
    await readFile(join(repoRoot, "sources", `${platform}.json`), "utf8"),
  ) as { key: string; company: string; params?: Record<string, string | number | boolean> }[];
  const entry = entries.find((e) => e.key === key);
  if (!entry) throw new Error(`Missing source ${platform}:${key}`);
  const source: SourceConfig = {
    id: `${platform}:${key}`,
    platform,
    key,
    company: entry.company,
    params: entry.params ?? {},
  };
  platformFor(source);
  return source;
}

const targets: [string, string][] = [
  ["lever", "Farcast"],
  ["greenhouse", "aircapture"],
  ["ashby", "42dot"],
];

await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });
const objects = new FilesystemObjects(outputDir);
const runDate = utcDate(Math.floor(Date.now() / 1000));
const startedAll = Date.now();
const results: Record<string, unknown>[] = [];

for (const [platform, key] of targets) {
  const source = await loadSource(platform, key);
  const store = new MemoryStore();
  const ingest = new FakeIngest();
  const queued: WorkMessage[] = [];
  const runtime: WorkerRuntime = {
    store,
    objects,
    ingest,
    queue: {
      send: async (message) => {
        queued.push(message);
      },
    },
    config: {
      landingPrefix: "landing",
      slicePostings: 100,
      sliceSeconds: 480,
      maxSlices: 2,
      collectorVersion: "local-e2e",
      runnerId: "local-e2e",
    },
    log: silentLogger,
    now: Date.now,
  };
  const started = Date.now();
  let message: WorkMessage = {
    kind: "start",
    runId: runIdFor(source.id, runDate),
    runDate,
    source,
    slices: 0,
  };
  let last: WorkerSummary | undefined;
  let invocations = 0;
  for (;;) {
    last = await handleMessage(message, runtime);
    invocations++;
    if (last.outcome !== "continued" || queued.length === 0) break;
    message = queued.shift()!;
  }
  results.push({
    source: source.id,
    company: source.company,
    outcome: last?.outcome,
    listed: last?.listed ?? null,
    changed: last?.changed ?? null,
    requests: last?.requests ?? null,
    invocations,
    duration_ms: Date.now() - started,
  });
}

const compact = await runCompaction({
  objects,
  landingPrefix: "landing",
  rawPrefix: "raw",
  log: silentLogger,
});
const rawFiles: string[] = [];
const collect = async (dir: string) => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await collect(full);
    else if (entry.name.endsWith(".parquet")) rawFiles.push(full.slice(outputDir.length + 1));
  }
};
await collect(join(outputDir, "raw"));
console.log(
  JSON.stringify(
    {
      outputDir,
      runDate,
      boards: results,
      boardsTotal: results.length,
      boardsComplete: results.filter((r) => r.outcome === "complete").length,
      seenTotal: results.reduce((sum, r) => sum + Number(r.listed ?? 0), 0),
      changedTotal: results.reduce((sum, r) => sum + Number(r.changed ?? 0), 0),
      requestsTotal: results.reduce((sum, r) => sum + Number(r.requests ?? 0), 0),
      durationMs: Date.now() - startedAll,
      compaction: compact,
      rawFiles,
    },
    null,
    2,
  ),
);
