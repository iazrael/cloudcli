/**
 * Antigravity Context Window Reader
 *
 * Reads the effective context window (`max_context_tokens`) that `agy` actually
 * enforces for a conversation from its native SQLite database
 * (`conversations/<sessionId>.db` → `gen_metadata`).
 *
 * Background: `agy acp`'s `usage_update.size` reports the model catalog's
 * theoretical input ceiling (e.g. 1,048,576 for Gemini 4), whereas Cortex's
 * planner enforces a lower active context/compaction window (e.g. 512,000 for
 * Gemini 4, 256,000 for Gemini 3.7/3.8 Flash, 840,000 for Claude 5.5) and
 * records it per generation inside `gen_metadata.data` at protobuf field path
 * `1` (ChatModelMetadata) → `9` (ChatStartMetadata) → `10`
 * (ContextWindowMetadata) → `4` (`max_context_tokens`).
 *
 * @module antigravity-context-window
 */

import fs from 'node:fs';

import Database from 'better-sqlite3';

import { sanitizeLeafDirectoryName } from '@/shared/utils.js';

import { getAntigravityConversationDbCandidates } from './antigravity-data-root.js';

/** Result of reading a conversation's latest recorded active context window. */
export type AntigravityContextWindowReading = {
  /** Active context window enforced by `agy` for that generation, in tokens. */
  maxContextTokens: number;
  /** `gen_metadata.idx` of the row that supplied `maxContextTokens`. */
  latestGenIdx: number;
};

/** Maximum byte length of a standard 64-bit protobuf base-128 varint. */
const MAX_PROTOBUF_VARINT_BYTES = 10;

/** Recent `gen_metadata` rows inspected in case the newest row is non-chat. */
const GEN_METADATA_LOOKBACK = 5;

const CHAT_MODEL_FIELD = 1;
const CHAT_START_METADATA_FIELD = 9;
const CONTEXT_WINDOW_METADATA_FIELD = 10;
const MAX_CONTEXT_TOKENS_FIELD = 4;

/**
 * Reads one 64-bit protobuf varint starting at `offset`, returning null on
 * truncation or overrun. Full 64-bit decoding is required because `agy`
 * encodes negative int64 sentinels (such as `ChatStartMetadata` field 2 = -1)
 * as 10-byte varints before `ContextWindowMetadata`.
 */
function readProtobufVarint64(buffer: Buffer, offset: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let cursor = offset;
  const limit = Math.min(buffer.length, offset + MAX_PROTOBUF_VARINT_BYTES);

  while (cursor < limit) {
    const byte = buffer[cursor];
    value |= BigInt(byte & 0x7f) << shift;
    cursor += 1;
    if ((byte & 0x80) === 0) {
      return { value, next: cursor };
    }
    shift += 7n;
  }

  return null;
}

/**
 * Collects all length-delimited (wire type 2) payloads for `targetField` in one
 * protobuf message, skipping every other field by wire length without
 * allocating or descending into huge prompt/tool sections.
 */
function collectLengthDelimitedFields(buffer: Buffer, targetField: number): Buffer[] | null {
  const matches: Buffer[] = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    const tag = readProtobufVarint64(buffer, cursor);
    if (!tag) return null;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber <= 0) return null;
    cursor = tag.next;

    if (wireType === 0) {
      const skipped = readProtobufVarint64(buffer, cursor);
      if (!skipped) return null;
      cursor = skipped.next;
    } else if (wireType === 1) {
      if (cursor + 8 > buffer.length) return null;
      cursor += 8;
    } else if (wireType === 2) {
      const length = readProtobufVarint64(buffer, cursor);
      if (!length) return null;
      const remaining = BigInt(buffer.length - length.next);
      if (length.value > remaining) return null;
      const end = length.next + Number(length.value);
      if (fieldNumber === targetField) {
        matches.push(buffer.subarray(length.next, end));
      }
      cursor = end;
    } else if (wireType === 5) {
      if (cursor + 4 > buffer.length) return null;
      cursor += 4;
    } else {
      return null;
    }
  }

  return matches;
}

/**
 * Reads the last positive varint (wire type 0) value for `targetField` in one
 * protobuf message, or null when absent or malformed.
 */
function readVarintField(buffer: Buffer, targetField: number): number | null {
  let matched: number | null = null;
  let cursor = 0;

  while (cursor < buffer.length) {
    const tag = readProtobufVarint64(buffer, cursor);
    if (!tag) return null;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber <= 0) return null;
    cursor = tag.next;

    if (wireType === 0) {
      const parsed = readProtobufVarint64(buffer, cursor);
      if (!parsed) return null;
      cursor = parsed.next;
      if (
        fieldNumber === targetField
        && parsed.value > 0n
        && parsed.value <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        matched = Number(parsed.value);
      }
    } else if (wireType === 1) {
      if (cursor + 8 > buffer.length) return null;
      cursor += 8;
    } else if (wireType === 2) {
      const length = readProtobufVarint64(buffer, cursor);
      if (!length) return null;
      const remaining = BigInt(buffer.length - length.next);
      if (length.value > remaining) return null;
      cursor = length.next + Number(length.value);
    } else if (wireType === 5) {
      if (cursor + 4 > buffer.length) return null;
      cursor += 4;
    } else {
      return null;
    }
  }

  return matched;
}

/**
 * Extracts `ContextWindowMetadata.max_context_tokens` (protobuf path
 * `1.9.10.4`) from one `gen_metadata.data` blob.
 *
 * Consumed by `readAntigravityConversationContextWindow` below and verified
 * directly by `antigravity-context-window.test.ts`.
 */
export function extractAntigravityMaxContextTokens(blob: Buffer): number | null {
  if (!Buffer.isBuffer(blob) || blob.length === 0) return null;

  const chatModels = collectLengthDelimitedFields(blob, CHAT_MODEL_FIELD);
  if (!chatModels || chatModels.length === 0) return null;

  let resolved: number | null = null;
  for (const chatModel of chatModels) {
    const startMetadatas = collectLengthDelimitedFields(chatModel, CHAT_START_METADATA_FIELD);
    if (!startMetadatas) continue;
    for (const startMetadata of startMetadatas) {
      const windowMetadatas = collectLengthDelimitedFields(startMetadata, CONTEXT_WINDOW_METADATA_FIELD);
      if (!windowMetadatas) continue;
      for (const windowMetadata of windowMetadatas) {
        const value = readVarintField(windowMetadata, MAX_CONTEXT_TOKENS_FIELD);
        if (value !== null) {
          resolved = value;
        }
      }
    }
  }

  return resolved;
}

/**
 * Reads the latest active context window recorded by `agy` for one native
 * conversation id from `conversations/<sessionId>.db`.
 *
 * Consumed by `antigravity-runtime.provider.ts` (live/settlement token budget
 * frames and persisted `token_usage.json`) and `antigravity-sessions.provider.ts`
 * (history load and `/cost` token usage). Returns null when the database is
 * absent, empty, locked, or uses an unrecognized schema so callers fall back
 * without disrupting the turn or history view.
 */
export function readAntigravityConversationContextWindow(
  sessionId: string | null | undefined,
): AntigravityContextWindowReading | null {
  const trimmed = sessionId?.trim();
  if (!trimmed) return null;

  let safeId: string;
  try {
    safeId = sanitizeLeafDirectoryName(trimmed, 'antigravity session id');
  } catch {
    return null;
  }

  const dbPath = getAntigravityConversationDbCandidates(safeId).find((candidate) => fs.existsSync(candidate));
  if (!dbPath) return null;

  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT ?')
        .all(GEN_METADATA_LOOKBACK) as Array<{ idx?: unknown; data?: unknown }>;
      for (const row of rows) {
        if (!Buffer.isBuffer(row.data)) continue;
        const maxContextTokens = extractAntigravityMaxContextTokens(row.data);
        if (maxContextTokens !== null) {
          const latestGenIdx = typeof row.idx === 'number' && Number.isFinite(row.idx) ? row.idx : 0;
          return { maxContextTokens, latestGenIdx };
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // Missing table, transient lock, or unreadable DB: callers degrade quietly.
  }

  return null;
}
