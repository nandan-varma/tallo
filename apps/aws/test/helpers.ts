import { type Ingest, reserveSlot } from "@tallo/collect";
import type {
  ApplyResult,
  CreateRun,
  Finalize,
  FinalizeResult,
  JobFacts,
  StartedRun,
} from "@tallo/contracts";
import { hostPk, hostSk, sourcePk, sourceSk } from "../src/keys.ts";
import type { ObjectStore } from "../src/object-store.ts";
import type { Item, PipelineStore } from "../src/store.ts";

export class MemoryStore implements PipelineStore {
  readonly items = new Map<string, Item>();

  private key(pk: string, sk: string): string {
    return `${pk}|${sk}`;
  }

  async get(pk: string, sk: string): Promise<Item | undefined> {
    const value = this.items.get(this.key(pk, sk));
    return value ? structuredClone(value) : undefined;
  }

  async put(item: Item): Promise<void> {
    this.items.set(this.key(String(item.pk), String(item.sk)), structuredClone(item));
  }

  async batchPut(items: Item[]): Promise<void> {
    for (const item of items) await this.put(item);
  }

  async claimSource(
    sourceId: string,
    runId: string,
    nowSec: number,
    claimUntilSec: number,
  ): Promise<boolean> {
    const pk = sourcePk(sourceId);
    const sk = sourceSk;
    const current = this.items.get(this.key(pk, sk));
    if (current && typeof current.claimUntil === "number" && current.claimUntil > nowSec) {
      return false;
    }
    this.items.set(this.key(pk, sk), {
      ...(current ?? { pk, sk }),
      claimUntil: claimUntilSec,
      queuedRunId: runId,
      updatedAt: nowSec,
    });
    return true;
  }

  async releaseSourceClaim(sourceId: string, runId: string): Promise<void> {
    const key = this.key(sourcePk(sourceId), sourceSk);
    const current = this.items.get(key);
    if (current && current.queuedRunId === runId) {
      this.items.set(key, { ...current, claimUntil: 0 });
    }
  }

  async reserveHostSlot(
    hostKey: string,
    gapMs: number,
    count: number,
    nowMs: number,
  ): Promise<number> {
    const pk = hostPk(hostKey);
    const key = this.key(pk, hostSk);
    const current = this.items.get(key);
    const nextFreeAt = typeof current?.nextFreeAt === "number" ? current.nextFreeAt : 0;
    const slot = reserveSlot(nextFreeAt, nowMs, gapMs, count);
    this.items.set(key, {
      ...(current ?? { pk, sk: hostSk }),
      nextFreeAt: slot.nextFreeAt,
      updatedAt: nowMs,
    });
    return slot.waitMs;
  }

  entries(): Item[] {
    return [...this.items.values()];
  }

  clear(): void {
    this.items.clear();
  }
}

export class MemoryObjects implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();

  async put(key: string, body: Uint8Array): Promise<void> {
    this.objects.set(key, new Uint8Array(body));
  }

  async get(key: string): Promise<Uint8Array | null> {
    const value = this.objects.get(key);
    return value ? new Uint8Array(value) : null;
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) this.objects.delete(key);
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }
}

interface RunState {
  runId: string;
  sourceId: string;
  status: "running" | "complete" | "partial";
  result: FinalizeResult;
}

/** In-memory implementation of the Tallo ingest protocol for worker tests. */
export class FakeIngest implements Ingest {
  readonly runs = new Map<string, RunState>();
  readonly jobs = new Map<string, Map<string, JobFacts>>();
  readonly blobs = new Map<string, Uint8Array>();
  busy = false;
  finalizeCalls = 0;

  private jobsOf(sourceId: string): Map<string, JobFacts> {
    let map = this.jobs.get(sourceId);
    if (!map) {
      map = new Map();
      this.jobs.set(sourceId, map);
    }
    return map;
  }

  async startRun(run: CreateRun): Promise<StartedRun> {
    if (this.busy) {
      const { IngestHttpError } = await import("../src/ingest-http.ts");
      throw new IngestHttpError(409, "Source is already running");
    }
    if (!this.runs.has(run.runId)) {
      this.runs.set(run.runId, {
        runId: run.runId,
        sourceId: run.source.id,
        status: "running",
        result: {
          status: "partial",
          closureApplied: false,
          closed: 0,
          reopened: 0,
          applied: false,
        },
      });
    }
    return { validator: null };
  }

  private changed(runId: string, postings: { id: string; hash: string }[]): string[] {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    const known = this.jobsOf(run.sourceId);
    return postings
      .filter((posting) => known.get(posting.id)?.sourceHash !== posting.hash)
      .map((p) => p.id);
  }

  async diff(runId: string, postings: { id: string; hash: string }[]): Promise<string[]> {
    return this.changed(runId, postings);
  }

  async diffOrFinish(
    runId: string,
    postings: { id: string; hash: string }[],
    finish: Omit<Finalize, "seenIds">,
  ): Promise<{ changed: string[]; finalized?: FinalizeResult }> {
    const changed = this.changed(runId, postings);
    if (changed.length > 0) return { changed };
    const finalized = await this.finalize(runId, {
      ...finish,
      seenIds: postings.map((p) => p.id),
    });
    return { changed: [], finalized };
  }

  async syncRun(
    runId: string,
    input: { finish: Omit<Finalize, "seenIds">; postings?: { id: string; hash: string }[] },
  ): Promise<{ changed: string[]; finalized?: FinalizeResult }> {
    if (input.postings) {
      const changed = this.changed(runId, input.postings);
      if (changed.length > 0) return { changed };
      const finalized = await this.finalize(runId, {
        ...input.finish,
        seenIds: input.postings.map((p) => p.id),
      });
      return { changed: [], finalized };
    }
    const finalized = await this.finalize(runId, { ...input.finish, seenIds: [] });
    return { changed: [], finalized };
  }

  async missingBlobs(hashes: string[]): Promise<string[]> {
    return hashes.filter((hash) => !this.blobs.has(hash));
  }

  async putJd(hash: string, gz: Uint8Array): Promise<void> {
    this.blobs.set(hash, gz);
  }

  async applyJobs(runId: string, jobs: JobFacts[]): Promise<ApplyResult> {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    const known = this.jobsOf(run.sourceId);
    const missing = new Set<string>();
    let applied = 0;
    for (const job of jobs) {
      if (!this.blobs.has(job.jdHash)) {
        missing.add(job.jdHash);
        continue;
      }
      known.set(job.postingId, job);
      applied++;
    }
    return { applied, missingBlobs: [...missing], invalid: [], bounded: [] };
  }

  async finalize(runId: string, body: Finalize): Promise<FinalizeResult> {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (run.status !== "running") return run.result;
    this.finalizeCalls++;
    const status = body.listingComplete ? "complete" : "partial";
    const result: FinalizeResult = {
      status,
      closureApplied: body.listingComplete && !body.notModified,
      closed: 1,
      reopened: 0,
      applied: true,
    };
    run.status = status;
    run.result = result;
    return result;
  }
}

export const greenhouseSource = {
  id: "greenhouse:acme",
  platform: "greenhouse",
  key: "acme",
  company: "Acme Corp",
  params: {},
};

const greenhousePayload = {
  jobs: [
    {
      id: 101,
      title: "Backend Engineer",
      absolute_url: "https://example.test/jobs/101",
      location: { name: "Austin, TX, United States" },
      content: "<p>Build reliable APIs.</p>",
      updated_at: "2026-12-01T00:00:00Z",
      first_published: "2026-12-01T00:00:00Z",
      metadata: [{ name: "Workplace Type", value: "Hybrid" }],
      offices: [{ location: "Austin, TX" }],
      departments: [{ name: "Engineering" }],
    },
    {
      id: 102,
      title: "Platform Engineer",
      absolute_url: "https://example.test/jobs/102",
      location: { name: "Remote - US" },
      content: "<p>Run the platform.</p>",
      updated_at: "2026-12-02T00:00:00Z",
      first_published: "2026-12-02T00:00:00Z",
      metadata: [{ name: "Workplace Type", value: "Remote" }],
      offices: [],
      departments: [{ name: "Engineering" }],
    },
  ],
};

export function fakeGreenhouseFetch(requests?: { url: string }[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests?.push({ url });
    if (url.startsWith("https://boards-api.greenhouse.io/v1/boards/acme/jobs")) {
      return new Response(JSON.stringify(greenhousePayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}
