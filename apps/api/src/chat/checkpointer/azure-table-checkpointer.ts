import { odata } from "@azure/data-tables";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver,
  compareWritesSortKeys,
  writesSortKey,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
} from "@langchain/langgraph-checkpoint";
import type { TableClientLike, TableEntityRow } from "../../azure";
import {
  decryptTokenPayload,
  encryptTokenPayload,
} from "../calendar/graph-provider";

const CHUNK_CHAR_LIMIT = 24_000;
const MAX_CHUNKS = 12;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const LATEST_ROW_PREFIX = "__latest__";
const ENCRYPTED_PREFIX = "enc:v1:";

function sanitizeKeySegment(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function getStatusCode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    const code = (error as { statusCode?: unknown }).statusCode;
    if (typeof code === "number") return code;
  }
  return undefined;
}

function encodeChunks(payload: string): Record<string, unknown> {
  const chunks: Record<string, unknown> = {};
  const count = Math.max(1, Math.ceil(payload.length / CHUNK_CHAR_LIMIT));
  if (count > MAX_CHUNKS) {
    throw new Error("Serialized checkpoint exceeds Azure Table Storage bounds");
  }
  chunks.chunkCount = count;
  for (let i = 0; i < count; i++) {
    chunks[`chunk${i}`] = payload.slice(
      i * CHUNK_CHAR_LIMIT,
      (i + 1) * CHUNK_CHAR_LIMIT,
    );
  }
  return chunks;
}

function decodeChunks(entity: Record<string, unknown>): string {
  const count = Number(entity.chunkCount ?? 0);
  if (!Number.isFinite(count) || count <= 0) return "";
  let out = "";
  for (let i = 0; i < count; i++) {
    const part = entity[`chunk${i}`];
    if (typeof part === "string") {
      out += part;
    }
  }
  return out;
}

interface StoredCheckpointEnvelope {
  checkpointType: string;
  checkpointBase64: string;
  metadataType: string;
  metadataBase64: string;
  parentCheckpointId?: string;
  checkpointId: string;
  checkpointNs: string;
  createdAtMs: number;
}

interface StoredWriteEnvelope {
  taskId: string;
  taskPath: string;
  idx: number;
  channel: string;
  valueType: string;
  valueBase64: string;
  checkpointId: string;
  checkpointNs: string;
}

export class AzureTableCheckpointer extends BaseCheckpointSaver {
  private readonly client: TableClientLike;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly encryptionKey?: string;

  constructor(
    client: TableClientLike,
    options?: { ttlMs?: number; now?: () => number; encryptionKey?: string },
  ) {
    super();
    this.client = client;
    this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options?.now ?? Date.now;
    this.encryptionKey =
      options?.encryptionKey && options.encryptionKey.length >= 32
        ? options.encryptionKey
        : undefined;
  }

  private encodeStoredPayload(
    payload: string,
    partitionKey: string,
    rowKey: string,
  ): string {
    if (!this.encryptionKey) return payload;
    return `${ENCRYPTED_PREFIX}${encryptTokenPayload(
      payload,
      this.encryptionKey,
      `${partitionKey}:${rowKey}`,
    )}`;
  }

  private decodeStoredPayload(
    raw: string,
    partitionKey: string,
    rowKey: string,
  ): string {
    if (!raw.startsWith(ENCRYPTED_PREFIX)) return raw;
    if (!this.encryptionKey) {
      throw new Error("Encrypted checkpoint cannot be read without encryptionKey");
    }
    return decryptTokenPayload(
      raw.slice(ENCRYPTED_PREFIX.length),
      this.encryptionKey,
      `${partitionKey}:${rowKey}`,
    );
  }

  private ckptPartition(threadId: string): string {
    return `ckpt_${sanitizeKeySegment(threadId)}`;
  }

  private writesPartition(threadId: string): string {
    return `ckwr_${sanitizeKeySegment(threadId)}`;
  }

  private ckptRowKey(checkpointNs: string, checkpointId: string): string {
    return `${sanitizeKeySegment(checkpointNs)}__${sanitizeKeySegment(checkpointId)}`;
  }

  private latestPointerRowKey(checkpointNs: string): string {
    return `${LATEST_ROW_PREFIX}${sanitizeKeySegment(checkpointNs)}`;
  }

  private async upsertEntity(entity: TableEntityRow): Promise<void> {
    try {
      await this.client.updateEntity(entity, "Replace");
    } catch (error) {
      if (getStatusCode(error) === 404) {
        await this.client.createEntity(entity);
        return;
      }
      throw error;
    }
  }

  private async loadPendingWrites(
    threadId: string,
    checkpointNs: string,
    checkpointId: string,
  ): Promise<CheckpointPendingWrite[]> {
    const partitionKey = this.writesPartition(threadId);
    const rowPrefix = `${sanitizeKeySegment(checkpointNs)}__${sanitizeKeySegment(checkpointId)}__`;
    const rowPrefixEnd = `${rowPrefix}~`;
    const items: { envelope: StoredWriteEnvelope; value: unknown }[] = [];

    const entities = this.client.listEntities({
      queryOptions: {
        filter: odata`PartitionKey eq ${partitionKey} and RowKey ge ${rowPrefix} and RowKey lt ${rowPrefixEnd}`,
      },
    });

    for await (const entity of entities) {
      const expires = Number(entity.expires ?? 0);
      if (expires > 0 && expires < this.now()) continue;
      const raw = decodeChunks(entity);
      if (!raw) continue;
      const rowKey = typeof entity.rowKey === "string" ? entity.rowKey : "";
      const decoded = this.decodeStoredPayload(raw, partitionKey, rowKey);
      const envelope = JSON.parse(decoded) as StoredWriteEnvelope;
      if (
        envelope.checkpointId !== checkpointId ||
        envelope.checkpointNs !== checkpointNs
      ) {
        continue;
      }
      const value = await this.serde.loadsTyped(
        envelope.valueType,
        Buffer.from(envelope.valueBase64, "base64"),
      );
      items.push({ envelope, value });
    }

    items.sort((a, b) =>
      compareWritesSortKeys(
        writesSortKey(a.envelope.taskPath, a.envelope.taskId, a.envelope.idx),
        writesSortKey(b.envelope.taskPath, b.envelope.taskId, b.envelope.idx),
      ),
    );

    return items.map(({ envelope, value }) => [
      envelope.taskId,
      envelope.channel,
      value,
    ]);
  }

  private async hydrateTuple(
    threadId: string,
    envelope: StoredCheckpointEnvelope,
  ): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(
      envelope.checkpointType,
      Buffer.from(envelope.checkpointBase64, "base64"),
    )) as Checkpoint;
    const metadata = (await this.serde.loadsTyped(
      envelope.metadataType,
      Buffer.from(envelope.metadataBase64, "base64"),
    )) as CheckpointMetadata;
    const pendingWrites = await this.loadPendingWrites(
      threadId,
      envelope.checkpointNs,
      envelope.checkpointId,
    );

    return {
      config: {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: envelope.checkpointNs,
          checkpoint_id: envelope.checkpointId,
        },
      },
      checkpoint,
      metadata,
      parentConfig: envelope.parentCheckpointId
        ? {
            configurable: {
              thread_id: threadId,
              checkpoint_ns: envelope.checkpointNs,
              checkpoint_id: envelope.parentCheckpointId,
            },
          }
        : undefined,
      pendingWrites,
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) return undefined;
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const checkpointId = config.configurable?.checkpoint_id as string | undefined;
    const partitionKey = this.ckptPartition(threadId);

    if (checkpointId) {
      const rowKey = this.ckptRowKey(checkpointNs, checkpointId);
      try {
        const entity = await this.client.getEntity(partitionKey, rowKey);
        const expires = Number(entity.expires ?? 0);
        if (expires > 0 && expires < this.now()) return undefined;
        const raw = decodeChunks(entity);
        if (!raw) return undefined;
        const decoded = this.decodeStoredPayload(raw, partitionKey, rowKey);
        const envelope = JSON.parse(decoded) as StoredCheckpointEnvelope;
        return this.hydrateTuple(threadId, envelope);
      } catch (error) {
        if (getStatusCode(error) === 404) return undefined;
        throw error;
      }
    }

    // O(1) fast path: check latest checkpoint pointer row before scanning partition
    const pointerRowKey = this.latestPointerRowKey(checkpointNs);
    try {
      const pointer = await this.client.getEntity(partitionKey, pointerRowKey);
      const pointerExpires = Number(pointer.expires ?? 0);
      const latestId =
        typeof pointer.latestCheckpointId === "string"
          ? pointer.latestCheckpointId
          : "";
      if (
        latestId &&
        (pointerExpires === 0 || pointerExpires >= this.now())
      ) {
        const targetRowKey = this.ckptRowKey(checkpointNs, latestId);
        const targetEntity = await this.client.getEntity(
          partitionKey,
          targetRowKey,
        );
        const targetExpires = Number(targetEntity.expires ?? 0);
        if (targetExpires === 0 || targetExpires >= this.now()) {
          const raw = decodeChunks(targetEntity);
          if (raw) {
            const decoded = this.decodeStoredPayload(
              raw,
              partitionKey,
              targetRowKey,
            );
            const envelope = JSON.parse(decoded) as StoredCheckpointEnvelope;
            return this.hydrateTuple(threadId, envelope);
          }
        }
      }
    } catch (error) {
      if (getStatusCode(error) !== 404) {
        throw error;
      }
    }

    let latest: StoredCheckpointEnvelope | null = null;
    const entities = this.client.listEntities({
      queryOptions: { filter: odata`PartitionKey eq ${partitionKey}` },
    });
    for await (const entity of entities) {
      const rowKey = typeof entity.rowKey === "string" ? entity.rowKey : "";
      if (rowKey.startsWith(LATEST_ROW_PREFIX)) continue;
      const expires = Number(entity.expires ?? 0);
      if (expires > 0 && expires < this.now()) continue;
      const raw = decodeChunks(entity);
      if (!raw) continue;
      const decoded = this.decodeStoredPayload(raw, partitionKey, rowKey);
      const envelope = JSON.parse(decoded) as StoredCheckpointEnvelope;
      if (envelope.checkpointNs !== checkpointNs) continue;
      if (
        !latest ||
        envelope.createdAtMs > latest.createdAtMs ||
        (envelope.createdAtMs === latest.createdAtMs &&
          envelope.checkpointId > latest.checkpointId)
      ) {
        latest = envelope;
      }
    }

    if (!latest) return undefined;
    return this.hydrateTuple(threadId, latest);
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) return;
    const checkpointNs = config.configurable?.checkpoint_ns as string | undefined;
    const beforeId = options?.before?.configurable?.checkpoint_id as
      | string
      | undefined;
    const partitionKey = this.ckptPartition(threadId);

    const envelopes: StoredCheckpointEnvelope[] = [];
    const entities = this.client.listEntities({
      queryOptions: { filter: odata`PartitionKey eq ${partitionKey}` },
    });
    for await (const entity of entities) {
      const rowKey = typeof entity.rowKey === "string" ? entity.rowKey : "";
      if (rowKey.startsWith(LATEST_ROW_PREFIX)) continue;
      const expires = Number(entity.expires ?? 0);
      if (expires > 0 && expires < this.now()) continue;
      const raw = decodeChunks(entity);
      if (!raw) continue;
      const decoded = this.decodeStoredPayload(raw, partitionKey, rowKey);
      const envelope = JSON.parse(decoded) as StoredCheckpointEnvelope;
      if (checkpointNs !== undefined && envelope.checkpointNs !== checkpointNs) {
        continue;
      }
      if (beforeId && envelope.checkpointId >= beforeId) continue;
      envelopes.push(envelope);
    }

    envelopes.sort(
      (a, b) =>
        b.createdAtMs - a.createdAtMs ||
        b.checkpointId.localeCompare(a.checkpointId),
    );

    const limited =
      options?.limit !== undefined
        ? envelopes.slice(0, options.limit)
        : envelopes;

    for (const envelope of limited) {
      yield await this.hydrateTuple(threadId, envelope);
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (!threadId) {
      throw new Error("thread_id is required in configurable");
    }
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const parentCheckpointId = config.configurable?.checkpoint_id as
      | string
      | undefined;

    const [checkpointType, checkpointBytes] =
      await this.serde.dumpsTyped(checkpoint);
    const [metadataType, metadataBytes] = await this.serde.dumpsTyped(metadata);

    const nowMs = this.now();
    const envelope: StoredCheckpointEnvelope = {
      checkpointType,
      checkpointBase64: Buffer.from(checkpointBytes).toString("base64"),
      metadataType,
      metadataBase64: Buffer.from(metadataBytes).toString("base64"),
      parentCheckpointId,
      checkpointId: checkpoint.id,
      checkpointNs,
      createdAtMs: nowMs,
    };

    const partitionKey = this.ckptPartition(threadId);
    const rowKey = this.ckptRowKey(checkpointNs, checkpoint.id);
    const payload = this.encodeStoredPayload(
      JSON.stringify(envelope),
      partitionKey,
      rowKey,
    );
    const expires = nowMs + this.ttlMs;
    await this.upsertEntity({
      partitionKey,
      rowKey,
      expires,
      ...encodeChunks(payload),
    });
    await this.upsertEntity({
      partitionKey,
      rowKey: this.latestPointerRowKey(checkpointNs),
      expires,
      latestCheckpointId: checkpoint.id,
    });

    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath = "",
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string | undefined;
    const checkpointId = config.configurable?.checkpoint_id as string | undefined;
    if (!threadId || !checkpointId) return;
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const nowMs = this.now();

    for (let idx = 0; idx < writes.length; idx++) {
      const [channel, value] = writes[idx];
      const [valueType, valueBytes] = await this.serde.dumpsTyped(value);
      const envelope: StoredWriteEnvelope = {
        taskId,
        taskPath,
        idx,
        channel,
        valueType,
        valueBase64: Buffer.from(valueBytes).toString("base64"),
        checkpointId,
        checkpointNs,
      };
      const partitionKey = this.writesPartition(threadId);
      const rowKey = `${sanitizeKeySegment(checkpointNs)}__${sanitizeKeySegment(checkpointId)}__${sanitizeKeySegment(taskId)}__${String(idx).padStart(4, "0")}`;
      const encodedPayload = this.encodeStoredPayload(
        JSON.stringify(envelope),
        partitionKey,
        rowKey,
      );
      await this.upsertEntity({
        partitionKey,
        rowKey,
        expires: nowMs + this.ttlMs,
        ...encodeChunks(encodedPayload),
      });
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    for (const partitionKey of [
      this.ckptPartition(threadId),
      this.writesPartition(threadId),
    ]) {
      const entities = this.client.listEntities({
        queryOptions: { filter: odata`PartitionKey eq ${partitionKey}` },
      });
      for await (const entity of entities) {
        if (entity.partitionKey && entity.rowKey) {
          try {
            await this.client.deleteEntity(entity.partitionKey, entity.rowKey);
          } catch (error) {
            if (getStatusCode(error) !== 404) throw error;
          }
        }
      }
    }
  }
}
