import type { PreparedEvidence } from "@tallo/collect";
import type { SourceConfig } from "@tallo/contracts";
import { DEDUPE_TTL_SECONDS, dedupePk, utcDate } from "./keys.ts";
import { writeLanding } from "./landing.ts";
import type { ObjectStore } from "./object-store.ts";
import type { Row } from "./schema.ts";
import type { Item, PipelineStore } from "./store.ts";

const safeName = (sourceId: string): string =>
  sourceId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);

/** Buffers evidence rows for one Lambda invocation and flushes them to landing + DynamoDB. */
export class EvidenceBuffer {
  private readonly groups = new Map<
    string,
    { date: string; platform: string; dataset: "postings" | "observations" | "runs"; rows: Row[] }
  >();
  private runs: Row[] = [];
  private runKey: string | null = null;
  private totalRows = 0;

  addPrepared(
    source: SourceConfig,
    runId: string,
    collectedAt: number,
    entry: PreparedEvidence,
  ): void {
    const facts = entry.facts;
    const date = utcDate(collectedAt);
    const row: Row = {
      platform: source.platform,
      date,
      source_id: source.id,
      source_key: source.key,
      company: source.company,
      posting_id: facts.postingId,
      run_id: runId,
      collected_at: collectedAt,
      source_hash: facts.sourceHash,
      dedupe_key: facts.dedupeKey,
      jd_hash: facts.jdHash,
      title: facts.title,
      url: facts.url,
      apply_url: facts.applyUrl,
      location_text: facts.locationText,
      city: facts.city,
      region: facts.region,
      country_code: facts.countryCode,
      work_mode: facts.workMode,
      department: facts.department,
      team: facts.team,
      employment_type: facts.employmentType,
      requisition_id: facts.requisitionId,
      posted_at: facts.postedAt,
      source_updated_at: facts.sourceUpdatedAt,
      expires_at: facts.expiresAt,
      excerpt: facts.excerpt,
      jd_bytes: facts.jdBytes,
      facts_json: JSON.stringify(facts.facts),
      raw_posting_json: entry.raw,
    };
    this.push(date, source.platform, "postings", row);
  }

  addObservations(
    source: SourceConfig,
    runId: string,
    runDate: string,
    postings: { id: string; hash: string }[],
    observedAt: number,
  ): void {
    for (const posting of postings) {
      this.push(runDate, source.platform, "observations", {
        platform: source.platform,
        date: runDate,
        source_id: source.id,
        posting_id: posting.id,
        source_hash: posting.hash,
        run_id: runId,
        observed_at: observedAt,
      });
    }
  }

  setRunRow(row: Row): void {
    this.runs = [row];
    this.runKey = safeName(String(row.source_id));
    this.totalRows++;
  }

  private push(
    date: string,
    platform: string,
    dataset: "postings" | "observations" | "runs",
    row: Row,
  ): void {
    const key = `${date}|${platform}|${dataset}`;
    let group = this.groups.get(key);
    if (!group) {
      group = { date, platform, dataset, rows: [] };
      this.groups.set(key, group);
    }
    group.rows.push(row);
    this.totalRows++;
  }

  get size(): number {
    return this.totalRows;
  }

  async flush(deps: {
    objects: ObjectStore;
    store: PipelineStore;
    landingPrefix: string;
    nowSec: number;
    name: string;
  }): Promise<string[]> {
    const keys: string[] = [];
    for (const group of this.groups.values()) {
      const key = await writeLanding(
        deps.objects,
        deps.landingPrefix,
        group.date,
        group.platform,
        group.dataset,
        `${safeName(deps.name)}-${group.dataset}`,
        group.rows,
      );
      if (key) keys.push(key);
    }
    if (this.runs.length > 0 && this.runKey) {
      const run = this.runs[0]!;
      const key = await writeLanding(
        deps.objects,
        deps.landingPrefix,
        String(run.date),
        String(run.platform),
        "runs",
        `${this.runKey}-${safeName(String(run.run_id))}-runs`,
        this.runs,
      );
      if (key) keys.push(key);
    }
    const dedupe = new Map<string, Item>();
    for (const group of this.groups.values()) {
      if (group.dataset !== "postings") continue;
      for (const row of group.rows) {
        const pk = dedupePk(String(row.source_id));
        const sk = String(row.posting_id);
        dedupe.set(`${pk}|${sk}`, {
          pk,
          sk,
          sourceId: String(row.source_id),
          postingId: sk,
          sourceHash: String(row.source_hash),
          dedupeKey: String(row.dedupe_key),
          jdHash: String(row.jd_hash),
          firstSeenAt: Number(row.collected_at),
          ttl: deps.nowSec + DEDUPE_TTL_SECONDS,
        });
      }
    }
    if (dedupe.size > 0) await deps.store.batchPut([...dedupe.values()]);
    this.groups.clear();
    this.runs = [];
    this.totalRows = 0;
    return keys;
  }
}
