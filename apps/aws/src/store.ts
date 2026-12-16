import {
  BatchWriteCommand,
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { reserveSlot } from "@tallo/collect";
import { hostPk, hostSk, sourcePk, sourceSk } from "./keys.ts";

export type Item = Record<string, unknown>;

export interface PipelineStore {
  get(pk: string, sk: string): Promise<Item | undefined>;
  put(item: Item): Promise<void>;
  batchPut(items: Item[]): Promise<void>;
  /** Conditional claim of a source for dispatch; false when another dispatch holds a live claim. */
  claimSource(
    sourceId: string,
    runId: string,
    nowSec: number,
    claimUntilSec: number,
  ): Promise<boolean>;
  releaseSourceClaim(sourceId: string, runId: string): Promise<void>;
  /** Reserve the next `count` start slots gapMs apart for a host; resolves with the wait for slot 0. */
  reserveHostSlot(hostKey: string, gapMs: number, count: number, nowMs: number): Promise<number>;
}

const isConditionalFailure = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  (error as { name?: string }).name === "ConditionalCheckFailedException";

/** DynamoDB implementation over one table (pk/sk, provisioned capacity). */
export class DynamoPipelineStore implements PipelineStore {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: {
    client: DynamoDBDocumentClient;
    tableName: string;
    sleep?: (ms: number) => Promise<void>;
  }) {
    this.client = options.client;
    this.tableName = options.tableName;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async get(pk: string, sk: string): Promise<Item | undefined> {
    const result = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { pk, sk } }),
    );
    return result.Item as Item | undefined;
  }

  async put(item: Item): Promise<void> {
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: item }));
  }

  async batchPut(items: Item[]): Promise<void> {
    for (let i = 0; i < items.length; i += 25) {
      let pending = items.slice(i, i + 25).map((item) => ({ PutRequest: { Item: item } }));
      for (let attempt = 0; attempt < 8 && pending.length > 0; attempt++) {
        const result = await this.client.send(
          new BatchWriteCommand({
            RequestItems: { [this.tableName]: pending },
          }),
        );
        const unprocessed = result.UnprocessedItems?.[this.tableName] ?? [];
        pending = unprocessed as typeof pending;
        if (pending.length > 0) await this.sleep(Math.min(2000, 50 * 2 ** attempt));
      }
      if (pending.length > 0) throw new Error("DynamoDB BatchWriteItem left unprocessed items");
    }
  }

  async claimSource(
    sourceId: string,
    runId: string,
    nowSec: number,
    claimUntilSec: number,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: sourcePk(sourceId), sk: sourceSk },
          UpdateExpression: "SET claimUntil = :until, queuedRunId = :runId, updatedAt = :now",
          ConditionExpression: "attribute_not_exists(claimUntil) OR claimUntil <= :now",
          ExpressionAttributeValues: {
            ":until": claimUntilSec,
            ":runId": runId,
            ":now": nowSec,
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  async releaseSourceClaim(sourceId: string, runId: string): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: sourcePk(sourceId), sk: sourceSk },
          UpdateExpression: "SET claimUntil = :zero",
          ConditionExpression: "queuedRunId = :runId",
          ExpressionAttributeValues: { ":zero": 0, ":runId": runId },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
  }

  async reserveHostSlot(
    hostKey: string,
    gapMs: number,
    count: number,
    nowMs: number,
  ): Promise<number> {
    const pk = hostPk(hostKey);
    for (let attempt = 0; attempt < 25; attempt++) {
      const current = await this.get(pk, hostSk);
      const raw = current?.nextFreeAt;
      const nextFreeAt = typeof raw === "number" ? raw : 0;
      const slot = reserveSlot(nextFreeAt, nowMs, gapMs, count);
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { pk, sk: hostSk },
            UpdateExpression: "SET nextFreeAt = :next, updatedAt = :now",
            ConditionExpression: current
              ? current.nextFreeAt !== undefined
                ? "nextFreeAt = :expected"
                : "attribute_not_exists(nextFreeAt)"
              : "attribute_not_exists(pk)",
            ExpressionAttributeValues: {
              ":next": slot.nextFreeAt,
              ":now": nowMs,
              ...(current && current.nextFreeAt !== undefined
                ? { ":expected": current.nextFreeAt }
                : {}),
            },
          }),
        );
        return slot.waitMs;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
      }
    }
    // A hot host under heavy contention: fall back to reserving from now rather than deadlocking.
    return reserveSlot(nowMs, nowMs, gapMs, count).waitMs;
  }
}
