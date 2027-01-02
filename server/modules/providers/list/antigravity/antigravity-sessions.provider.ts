/**
 * Antigravity Sessions Provider
 *
 * Implements IProviderSessions for the Antigravity CLI (agy).
 * Handles message normalization from live stream-json events and loads history
 * from transcript JSONL log files.
 *
 * @module antigravity-sessions.provider
 */

import { readFile } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { stripBotContextEnvelope, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import { hasConnection, sessionsDb, sessionTurnFailuresDb } from '@/modules/database/index.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  ProviderSessionUsageInput,
  ProviderTokenUsageResult,
  SubagentActivity,
  SubagentInfo,
} from '@/shared/types.js';
import {
  ProviderDisplayAssetError,
  readJsonlRecords,
  compactProviderPayload,
  AppError,
  createCompactionMessage,
  createNormalizedMessage,
  generateMessageId,
  normalizeProjectPath,
  parseAntigravityWorkspacePath,
  readObjectRecord,
  readOptionalString,
  readUsageNumber,
  measurePathBytes,
  removePathIfExists,
  sanitizeLeafDirectoryName,
  SUBAGENT_TOOL_NAME,
  sliceTailPage,
  truncateSubagentActivity,
} from '@/shared/utils.js';

import {
  getAntigravityBrainRoots,
  getAntigravityDataRoot,
  getAntigravitySummariesDbPath,
  getAntigravityTranscriptCandidates,
} from './antigravity-data-root.js';
import { readAntigravityConversationContextWindow } from './antigravity-context-window.js';
import {
  ANTIGRAVITY_SPAWN_TOOL,
  antigravityBackgroundWork,
  buildAntigravityAgentToolId,
  buildAntigravityToolId,
  buildAntigravityToolRowId,
  createAntigravityAgentRow,
  extractAntigravitySubagents,
  judgeAntigravityAgent,
  parseCreatedSubagentIds,
  readTrackedAgentIds,
  readAgentReports,
  readInvokedAgentSpecs,
  SPAWN_RECEIPT_PATTERN,
} from './antigravity-subagent.js';
import { releaseActiveAntigravityResidentSession } from './antigravity-acp-session-manager.js';
import { antigravityFork } from './antigravity-fork.provider.js';
import { toAskUserQuestionCard } from './antigravity-question.js';
import { forkHistoryPath, readCanonicalAntigravityTranscript } from './antigravity-transcript.provider.js';

const ANTIGRAVITY_STEP_ANCHOR_PATTERN = /^step-(0|[1-9]\d*)$/;

/**
 * Parses a transcript USER_INPUT / USER_EXPLICIT entry into the visible user
 * prompt shape rendered by `fetchHistory` and addressed by `resolveEditAnchor`.
 * Returns `null` for internal or empty rows that never render a user bubble.
 */
function parseVisibleAntigravityUserPrompt(
  rawContent: string,
  contentCompleteness: 'complete' | 'truncated',
) {
  let cleanText = rawContent
    .replace(/<USER_REQUEST>\s*/g, '')
    .replace(/<\/USER_REQUEST>\s*/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');

  cleanText = stripSystemMessageBlocks(cleanText).trim();

  const envelope = stripBotContextEnvelope(cleanText);
  // A compact transcript can end inside the instructions before any user text.
  const prompt = envelope?.strippedText ?? (contentCompleteness === 'truncated'
    ? stripBotContextEnvelopeText(cleanText)
    : cleanText);
  const parsedImages = parseImagesInputTag(prompt);
  const parsedFiles = parseFilesInputTag(parsedImages.text);

  if (!parsedFiles.text.trim() && parsedImages.attachments.length === 0) {
    return null;
  }

  return {
    text: parsedFiles.text,
    badge: envelope?.badge,
    images: parsedImages.attachments,
    files: parsedFiles.attachments,
  };
}

const PROVIDER = 'antigravity';

/**
 * Builds the identity shared by Antigravity's live assistant delta and its
 * eventual PLANNER_RESPONSE transcript row. Missing native step indexes stay
 * unidentified so clients can fall back to their legacy reconciliation rules.
 */
function buildAntigravityAssistantRowKey(stepIndex: number | undefined): string | undefined {
  return stepIndex === undefined ? undefined : `assistant-step:${stepIndex}`;
}

/**
 * Finds the transcript.jsonl file for a session across possible brain directories.
 */
function findTranscriptPath(sessionId: string): string | null {
  const safeId = sanitizeLeafDirectoryName(sessionId, 'antigravity session id');

  for (const candidate of [...getAntigravityTranscriptCandidates(safeId), forkHistoryPath(safeId)]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Decides which transcript ERROR_MESSAGE rows surface as history error rows,
 * used only by {@link AntigravitySessionsProvider.fetchHistory}.
 *
 * agy writes one ERROR_MESSAGE row per failed API attempt, and most turns
 * retry past their failures (measured across real transcripts: 37 of 41
 * turns with errors recovered). The live stream never shows those attempts —
 * it only reports the turn's final outcome — so history must match:
 *
 * - A run of adjacent ERROR_MESSAGE rows is "recovered" when a
 *   `PLANNER_RESPONSE` or `source: MODEL` row (a reply, tool call/result, or
 *   agent receipt) appears after the run's last row but before the turn's
 *   next user prompt. Recovered rows never render.
 * - A turn that died on errors emits ONE error row for the whole run,
 *   anchored at the run's last row (its timestamp and step index), so the
 *   failure the live error frame reported survives a reload.
 *
 * Returns the rows to skip (recovered runs plus the interior of emitted
 * runs) and, for each emitted run, its last index mapped to the attempt
 * count. Rows are addressed by position in the merged canonical stream.
 */
function planAntigravityErrorRows(entries: AnyRecord[]): { skip: Set<number>; emitAt: Map<number, number> } {
  const skip = new Set<number>();
  const emitAt = new Map<number, number>();

  const isErrorRow = (entry: AnyRecord | undefined): boolean =>
    readOptionalString(entry?.type) === 'ERROR_MESSAGE';

  // Position of the next user prompt at or after each index; one turn's
  // failures end where the next turn begins.
  const nextUserIndex = new Array<number>(entries.length);
  let nextUser = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    nextUserIndex[i] = nextUser;
    const entry = entries[i];
    if (readOptionalString(entry?.type) === 'USER_INPUT' || readOptionalString(entry?.source) === 'USER_EXPLICIT') {
      nextUser = i;
    }
  }

  let start = 0;
  while (start < entries.length) {
    if (!isErrorRow(entries[start])) {
      start += 1;
      continue;
    }
    let end = start;
    while (end + 1 < entries.length && isErrorRow(entries[end + 1])) {
      end += 1;
    }

    // Recovery evidence is only meaningful after the run's last failure:
    // rows between two attempts (a retried tool call, for instance) do not
    // clear the run that died later.
    const turnEnd = nextUserIndex[end];
    let recovered = false;
    for (let j = end + 1; j < turnEnd && !recovered; j++) {
      const entry = entries[j];
      recovered = readOptionalString(entry?.type) === 'PLANNER_RESPONSE' || readOptionalString(entry?.source) === 'MODEL';
    }

    if (recovered) {
      for (let k = start; k <= end; k++) skip.add(k);
    } else {
      for (let k = start; k < end; k++) skip.add(k);
      emitAt.set(end, end - start + 1);
    }
    start = end + 1;
  }

  return { skip, emitAt };
}

/**
 * Rewrites the trailing collapsed error row with the failure the live run
 * actually reported, when one is stored for this app session.
 *
 * agy never writes a turn's final error into its transcript — only the
 * per-attempt `API error (attempt N)` rows the collapse above reassembles.
 * The notification orchestrator persists the real final message, so a
 * reloaded timeline can say what the push the user already received said.
 * Guards keep the overlay conservative: only the last message overall is a
 * candidate (a later successful turn owns the tail), and a stored failure
 * older than that row's transcript timestamp is not this turn's failure.
 * Skipped entirely without an open DB (tests and pre-init paths): the raw
 * collapsed row is then exactly what history always showed.
 */
function overlayStoredTurnFailure(appSessionId: string, messages: NormalizedMessage[]): void {
  if (!hasConnection() || messages.length === 0) {
    return;
  }

  const failure = sessionTurnFailuresDb.getTurnFailure(appSessionId);
  if (!failure) {
    return;
  }

  const last = messages[messages.length - 1];
  if (last.kind !== 'error') {
    return;
  }

  const rowTime = Date.parse(last.timestamp);
  const failureTime = Date.parse(failure.failedAt);
  if (!Number.isFinite(rowTime) || !Number.isFinite(failureTime) || failureTime < rowTime) {
    return;
  }

  // Keep the retry count the collapse computed: the stored text already
  // wraps the raw error, so the suffix is the only lost detail.
  const attempts = /\(failed after (\d+) attempts\)$/.exec(String(last.content ?? ''));
  last.content = attempts
    ? `${failure.errorText} (failed after ${attempts[1]} attempts)`
    : failure.errorText;
}

/**
 * Reads a usage snapshot from one Antigravity transcript.jsonl.
 *
 * Transcripts carry the usage either on a `result` event or on bare
 * total/input/output lines. A `result` block is the run's cumulative bill,
 * while every other usage block is the prompt of the step that wrote it — that
 * last step is what the context window currently holds. When no explicit usage
 * was recorded the transcript is re-scanned and characters are estimated at
 * ~3 chars/token so long conversations still show a ballpark figure instead of
 * zeros.
 */
async function readAntigravityTokenUsage(filename: string): Promise<ProviderTokenUsageResult> {
  let contextInputTokens = 0;
  let contextOutputTokens = 0;
  let contextTotal = 0;
  let cumulativeInputTokens = 0;
  let cumulativeOutputTokens = 0;
  let cumulativeTotal = 0;
  let estimatedInputChars = 0;
  let estimatedOutputChars = 0;

  for await (const entry of readJsonlRecords(filename)) {
    const contentLength = typeof entry.content === 'string' ? entry.content.length : 0;
    const thinkingLength = typeof entry.thinking === 'string' ? entry.thinking.length : 0;
    if (entry.source === 'MODEL' || entry.type === 'PLANNER_RESPONSE') estimatedOutputChars += contentLength + thinkingLength;
    else estimatedInputChars += contentLength;

    const isResult = entry.event === 'result' || Boolean(readObjectRecord(entry.result)?.usage);
    const usage = entry.usage ?? entry.result?.usage
      ?? (entry.event === 'result' ? entry.result?.usage : null) ?? entry.payload?.usage ?? null;
    if (usage) {
      const freshInputTokens = readUsageNumber(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens);
      const outputTokens = readUsageNumber(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens);
      const totalTokens = readUsageNumber(usage.total_tokens ?? usage.totalTokens) || freshInputTokens + outputTokens;
      // agy bills cache reads only in `total_tokens`; folding the difference
      // into the input half keeps every reader on the app-wide contract:
      // used = input + output, with cache hits counted as input.
      const inputTokens = freshInputTokens + Math.max(0, totalTokens - freshInputTokens - outputTokens);
      if (isResult) {
        cumulativeInputTokens = inputTokens;
        cumulativeOutputTokens = outputTokens;
        cumulativeTotal = totalTokens;
      } else {
        contextInputTokens = inputTokens;
        contextOutputTokens = outputTokens;
        contextTotal = totalTokens;
        // Steps are per-request prompts; adding them is this engine's own
        // convention for the run's bill when no `result` block was written.
        cumulativeInputTokens += inputTokens;
        cumulativeOutputTokens += outputTokens;
        cumulativeTotal += totalTokens;
      }
    } else if (typeof entry.total_tokens === 'number' || typeof entry.tokens === 'number') {
      const freshInput = readUsageNumber(entry.input_tokens ?? entry.prompt_tokens);
      const outputTokens = readUsageNumber(entry.output_tokens ?? entry.completion_tokens);
      contextTotal = readUsageNumber(entry.total_tokens ?? entry.tokens);
      contextOutputTokens = outputTokens;
      // Cache rides in the total the way agy's `total_tokens` does; fold it
      // into the input half so the halves add up to the occupancy.
      contextInputTokens = freshInput + Math.max(0, contextTotal - freshInput - outputTokens);
    } else if (typeof entry.input_tokens === 'number' || typeof entry.output_tokens === 'number') {
      // agy ACP transcripts bill each planner step flat on the row (no nested
      // usage block): fresh input, cache reads and output. Cache reads fold
      // into the input halves — the same "input includes cache hits" reading
      // every other provider reports — so the halves add up to the totals.
      const freshInput = readUsageNumber(entry.input_tokens);
      const outputTokens = readUsageNumber(entry.output_tokens);
      const cacheRead = readUsageNumber(entry.cache_read_tokens);
      contextInputTokens = freshInput + cacheRead;
      contextOutputTokens = outputTokens;
      contextTotal = freshInput + cacheRead + outputTokens;
      cumulativeInputTokens += freshInput + cacheRead;
      cumulativeOutputTokens += outputTokens;
      cumulativeTotal += contextTotal;
    }
  }

  if (contextTotal === 0 && contextInputTokens === 0 && contextOutputTokens === 0) {
    if (cumulativeTotal > 0 || cumulativeInputTokens > 0 || cumulativeOutputTokens > 0) {
      // A transcript that recorded only the run's `result` block has no
      // per-step reading left; the run total is the best context answer.
      contextTotal = cumulativeTotal || cumulativeInputTokens + cumulativeOutputTokens;
      contextInputTokens = cumulativeInputTokens;
      contextOutputTokens = cumulativeOutputTokens;
    } else {
      contextInputTokens = Math.ceil(estimatedInputChars / 3);
      contextOutputTokens = Math.ceil(estimatedOutputChars / 3);
      contextTotal = contextInputTokens + contextOutputTokens;
      cumulativeInputTokens = contextInputTokens;
      cumulativeOutputTokens = contextOutputTokens;
      cumulativeTotal = contextTotal;
    }
  }

  return {
    used: contextTotal || contextInputTokens + contextOutputTokens,
    inputTokens: contextInputTokens,
    outputTokens: contextOutputTokens,
    cumulative: {
      used: cumulativeTotal || cumulativeInputTokens + cumulativeOutputTokens,
      inputTokens: cumulativeInputTokens,
      outputTokens: cumulativeOutputTokens,
    },
    breakdown: { input: contextInputTokens, output: contextOutputTokens },
  };
}

function cleanToolArgValue(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return val;
}

/**
 * Extracts a human-readable message from a tool step's `error` field. agy
 * sends either a plain string or a structured object such as
 * `{ type: 'TOOL_ERROR', message: 'search path ... does not exist' }`; only
 * the object's `message` carries the actionable text, so reading the field as
 * a plain string loses it and the transcript degenerates to a generic
 * 'Tool execution error' fallback.
 */
function readToolErrorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return readOptionalString(value);
  }
  if (value && typeof value === 'object') {
    return readOptionalString((value as { message?: unknown }).message);
  }
  return undefined;
}

/**
 * Strips outer quoted strings that Antigravity CLI occasionally emits in transcript tool arguments.
 */
export function normalizeAntigravityToolArgs(args: unknown): AnyRecord {
  const record = readObjectRecord(args);
  if (!record) return {};
  const cleaned: AnyRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') {
      cleaned[key] = cleanToolArgValue(value);
    } else if (Array.isArray(value)) {
      cleaned[key] = value.map(cleanToolArgValue);
    } else if (value && typeof value === 'object') {
      cleaned[key] = normalizeAntigravityToolArgs(value);
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

// Antigravity's transcript writer prepends `Created At: ...\nCompleted At: ...\n`
// to every tool result row; live ACP frames do not include this banner. Strip it
// from paired tool results so JSON/MCP payloads match live output identically.
const ANTIGRAVITY_TOOL_RESULT_TIMESTAMP_HEADER = /^Created At:\s*[^\r\n]+\r?\nCompleted At:\s*[^\r\n]+(?:\r?\n)+/;

function stripAntigravityToolResultHeader(text: string): string {
  return text.replace(ANTIGRAVITY_TOOL_RESULT_TIMESTAMP_HEADER, '').trim();
}

/**
 * Cleans Antigravity engine internal wrapper blocks and system notifications.
 */
export function cleanAntigravityMessageContent(
  text: string,
  mode: 'user' | 'assistant' | 'tool_result',
): string {
  if (!text || typeof text !== 'string') return '';

  const hasDisclaimer = /The following is a <SYSTEM_MESSAGE>/i.test(text);
  const hasSystemTag = /<SYSTEM_MESSAGE>/i.test(text);

  if (!hasDisclaimer && !hasSystemTag) {
    const trimmed = text.trim();
    return mode === 'tool_result' ? stripAntigravityToolResultHeader(trimmed) : trimmed;
  }

  // 1. User messages: pure system notifications or wakeups must be completely stripped.
  if (mode === 'user') {
    let cleaned = text
      .replace(/The following is a <SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '');

    // Handle unclosed system message blocks or trailing disclaimers
    cleaned = cleaned.replace(/The following is a <SYSTEM_MESSAGE>[\s\S]*$/i, '');
    cleaned = cleaned.replace(/<SYSTEM_MESSAGE>[\s\S]*$/i, '');
    return cleaned.trim();
  }

  // 2. Assistant messages: drop task-finish notifications and server notices entirely.
  if (mode === 'assistant') {
    if (
      /content=Task id "[^"]+" finished with result:/i.test(text) ||
      /content=Task finished with result:/i.test(text) ||
      /content=\[Notice\]/i.test(text)
    ) {
      return '';
    }
  }

  // 3. Unwrap inner payload for tool results or valid assistant responses (e.g. subagents)
  let cleaned = text
    .replace(/The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>/gi, '')
    .replace(/<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>/gi, '')
    .trim();

  cleaned = cleaned.replace(/^\[Message\][^\n]*?content=(?:Task id "[^"]+" finished with result:\s*)?/i, '');

  if (/^\[Notice\]/i.test(cleaned)) {
    return '';
  }

  const finalCleaned = cleaned.trim();
  return mode === 'tool_result' ? stripAntigravityToolResultHeader(finalCleaned) : finalCleaned;
}

/**
 * Recognizes the header Antigravity's tool runner prepends to every tool
 * result (`Created At:` / `Completed At:`, optionally followed by a file or
 * command banner). Results that never find their call must not reach the UI as
 * assistant prose, so this guards the last-resort text fallback.
 */
function looksLikeToolResultPayload(text: string): boolean {
  return /^Created At:\s*\S+[\s\S]*?^Completed At:\s*\S+/m.test(text);
}

/**
 * Strips Antigravity engine internal wrapper blocks completely (used for user messages).
 */
export function stripSystemMessageBlocks(text: string): string {
  return cleanAntigravityMessageContent(text, 'user');
}

/**
 * Unwraps Antigravity engine internal wrapper blocks while preserving inner payload (used for tool results).
 */
export function unwrapSystemMessageContent(text: string): string {
  return cleanAntigravityMessageContent(text, 'tool_result');
}

/**
 * Normalizes one step or event from Antigravity CLI stream-json or transcript logs.
 */
//----------------- ANTIGRAVITY DURABLE SUMMARY STORE ------------

/** One top-level protobuf field, kept as its raw bytes plus its tag. */
type AntigravityProtobufField = {
  fieldNumber: number;
  wireType: number;
  bytes: Buffer;
};

/** Reads one protobuf varint and returns the value plus the next offset. */
function readProtobufVarint(buffer: Buffer, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let cursor = offset;

  while (cursor < buffer.length) {
    const byte = buffer[cursor];
    value |= (byte & 0x7f) << shift;
    cursor += 1;
    if ((byte & 0x80) === 0) {
      return { value, next: cursor };
    }
    shift += 7;
    if (shift > 28) {
      throw new Error('protobuf varint is too long');
    }
  }

  throw new Error('truncated protobuf varint');
}

/**
 * Splits a protobuf buffer into its top-level fields.
 *
 * Antigravity's `jetbox_summaries_proto.pb` is a flat sequence of
 * length-delimited records, so callers can drop whole conversations and
 * re-concatenate the rest without knowing the message schema.
 */
function splitTopLevelProtobufFields(buffer: Buffer): AntigravityProtobufField[] {
  const fields: AntigravityProtobufField[] = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    const start = cursor;
    const key = readProtobufVarint(buffer, cursor);
    const fieldNumber = Math.floor(key.value / 8);
    const wireType = key.value % 8;
    let end: number;

    if (wireType === 0) {
      end = readProtobufVarint(buffer, key.next).next;
    } else if (wireType === 2) {
      const length = readProtobufVarint(buffer, key.next);
      end = length.next + length.value;
    } else if (wireType === 5) {
      end = key.next + 4;
    } else if (wireType === 1) {
      end = key.next + 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }

    if (fieldNumber <= 0 || end > buffer.length) {
      throw new Error('malformed protobuf field');
    }

    fields.push({ fieldNumber, wireType, bytes: buffer.subarray(start, end) });
    cursor = end;
  }

  return fields;
}

/**
 * Reads a length-delimited protobuf field's payload, or null when the bytes do
 * not start with a wire-type-2 field. Used to compare a summary record's
 * session id exactly rather than by substring.
 */
function readLengthDelimitedPayload(bytes: Buffer): Buffer | null {
  try {
    const key = readProtobufVarint(bytes, 0);
    if (key.value % 8 !== 2) {
      return null;
    }
    const length = readProtobufVarint(bytes, key.next);
    return bytes.subarray(length.next, length.next + length.value);
  } catch {
    return null;
  }
}

/**
 * Whether a top-level summary record is the one for `sessionId`.
 *
 * A real `jetbox_summaries_proto.pb` is a flat sequence of repeated top-level
 * field 1 records (confirmed against an agy 2026-10 file: `0a <len>` per
 * record), and each record starts with field 1 = the conversation UUID
 * (`0a 24 <36-byte id>`, followed by field 2 = the summary payload). Comparing
 * that exact field prevents deleting an unrelated record that merely embeds the
 * id in a parent/child link or in "resumed from …" text. A record whose shape
 * does not match is kept, never pruned.
 */
function summaryRecordMatchesSessionId(record: Buffer, ids: ReadonlySet<string>): boolean {
  const payload = readLengthDelimitedPayload(record);
  if (!payload) {
    return false;
  }

  let nested: AntigravityProtobufField[];
  try {
    nested = splitTopLevelProtobufFields(payload);
  } catch {
    return false;
  }

  const idField = nested.find((field) => field.fieldNumber === 1 && field.wireType === 2);
  if (!idField) {
    return false;
  }
  const recordId = readLengthDelimitedPayload(idField.bytes);
  if (!recordId) {
    return false;
  }
  return ids.has(recordId.toString('utf8'));
}

/**
 * Removes the given conversations from Antigravity's durable summary store
 * (`jetbox_summaries_proto.pb`).
 *
 * `conversation_summaries.db` is only a cache: on every `agy` startup the
 * engine rebuilds it from this protobuf, so deleting a row from the database
 * alone lets a hard-deleted session reappear on the next run. Each top-level
 * field 1 record is one conversation, matched by its exact session-id field and
 * rewritten without the removed records. The original file is copied to
 * `<file>.cloudcli-bak` before the rewrite, and any parse or write failure
 * leaves the live file untouched and logs a warning.
 *
 * Exported for tests only.
 */
export function pruneAntigravitySummaryRecords(filePath: string, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0 || !fs.existsSync(filePath)) {
    return false;
  }

  let fields: AntigravityProtobufField[];
  try {
    fields = splitTopLevelProtobufFields(fs.readFileSync(filePath));
  } catch (error) {
    console.warn('[AntigravitySessions] Could not parse jetbox_summaries_proto.pb; leaving it untouched:', error);
    return false;
  }

  const kept = fields.filter((field) => {
    if (field.fieldNumber !== 1 || field.wireType !== 2) {
      return true;
    }
    return !summaryRecordMatchesSessionId(field.bytes, ids);
  });

  if (kept.length === fields.length) {
    return false;
  }

  const temporaryPath = `${filePath}.cloudcli-tmp`;
  try {
    // Cheap insurance: this file is the engine's durable store, so keep the
    // pre-rewrite bytes next to it for manual recovery.
    fs.copyFileSync(filePath, `${filePath}.cloudcli-bak`);
    fs.writeFileSync(temporaryPath, Buffer.concat(kept.map((field) => field.bytes)));
    fs.renameSync(temporaryPath, filePath);
    return true;
  } catch (error) {
    console.warn('[AntigravitySessions] Failed to rewrite jetbox_summaries_proto.pb; leaving it untouched:', error);
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {
      // Best-effort cleanup; the original file was never replaced.
    }
    return false;
  }
}

/**
 * Drops `cache/last_conversations.json` pointers that name a deleted
 * conversation, so the engine stops treating it as a workspace's last session.
 *
 * Exported for tests only.
 */
export function pruneAntigravityConversationPointers(filePath: string, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0 || !fs.existsSync(filePath)) {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    console.warn('[AntigravitySessions] Could not parse cache/last_conversations.json; leaving it untouched:', error);
    return false;
  }

  const record = readObjectRecord(parsed);
  if (!record) {
    return false;
  }

  let changed = false;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (typeof value === 'string' && ids.has(value)) {
      delete record[key];
      changed = true;
    }
  }

  if (!changed) {
    return false;
  }

  const temporaryPath = `${filePath}.cloudcli-tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(temporaryPath, filePath);
  return true;
}

/**
 * Drops deleted conversation entries from `cache/conversation_metadata.json`
 * so purged sessions leave no cached metadata behind.
 *
 * Exported for tests only.
 */
export function pruneAntigravityConversationMetadata(filePath: string, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0 || !fs.existsSync(filePath)) {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    console.warn('[AntigravitySessions] Could not parse cache/conversation_metadata.json; leaving it untouched:', error);
    return false;
  }

  const record = readObjectRecord(parsed);
  const conversations = readObjectRecord(record?.conversations);
  if (!record || !conversations) {
    return false;
  }

  let changed = false;
  for (const id of ids) {
    if (Object.prototype.hasOwnProperty.call(conversations, id)) {
      delete conversations[id];
      changed = true;
    }
  }

  if (!changed) {
    return false;
  }

  const temporaryPath = `${filePath}.cloudcli-tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(temporaryPath, filePath);
  return true;
}

/**
 * Removes the given conversations from every durable Antigravity store the
 * engine rebuilds `conversation_summaries.db` from. Consumers: `cleanupSession`
 * and `cleanupProjectStorage`.
 */
function pruneAntigravityDurableStores(ids: ReadonlySet<string>): boolean {
  const dataRoot = getAntigravityDataRoot();
  const prunedPb = pruneAntigravitySummaryRecords(
    path.join(dataRoot, 'jetbox_summaries_proto.pb'),
    ids,
  );
  const prunedPointers = pruneAntigravityConversationPointers(
    path.join(dataRoot, 'cache', 'last_conversations.json'),
    ids,
  );
  const prunedMetadata = pruneAntigravityConversationMetadata(
    path.join(dataRoot, 'cache', 'conversation_metadata.json'),
    ids,
  );
  return prunedPb || prunedPointers || prunedMetadata;
}

export class AntigravitySessionsProvider implements IProviderSessions {
  /**
   * Normalizes live stream-json events or objects into NormalizedMessage array.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(compactProviderPayload(rawMessage));
    if (!raw) {
      if (typeof rawMessage === 'string' && rawMessage.trim()) {
        return [createNormalizedMessage({
          kind: 'stream_delta',
          content: rawMessage,
          sessionId,
          provider: PROVIDER,
        })];
      }
      return [];
    }

    const messages: NormalizedMessage[] = [];

    // 1. Live stream-json event: init
    if (raw.event === 'init' && raw.init) {
      const initData = readObjectRecord(raw.init);
      const conversationId = readOptionalString(raw.conversation_id) ?? sessionId;
      messages.push(createNormalizedMessage({
        kind: 'session_created',
        sessionId: conversationId,
        newSessionId: conversationId ?? undefined,
        provider: PROVIDER,
        content: `Session initialized: ${conversationId}`,
      }));
      return messages;
    }

    // 2. Live stream-json event: step_update
    if (raw.event === 'step_update' && raw.step_update) {
      const step = readObjectRecord(raw.step_update);
      if (!step) return [];

      const stepType = readOptionalString(step.step_type);
      const state = readOptionalString(step.state);
      const textDelta = readOptionalString(step.text_delta);
      const stepIndex = typeof step.step_index === 'number' ? step.step_index : undefined;

      // A checkpoint is Antigravity's compaction: running while it summarizes,
      // done once the summary is in. The summary itself only reaches the
      // transcript, so history adds it.
      if (stepType === 'checkpoint' && stepIndex !== undefined && (state === 'ACTIVE' || state === 'DONE' || state === 'ERROR')) {
        messages.push(createCompactionMessage({
          id: `msg_${sessionId}_${stepIndex}_compact`,
          sessionId,
          provider: PROVIDER,
          phase: state === 'ACTIVE' ? 'running' : state === 'ERROR' ? 'failed' : 'done',
        }));
      }

      // Agent streaming text delta
      if (stepType === 'agent_response' && textDelta) {
        messages.push(createNormalizedMessage({
          id: generateMessageId(PROVIDER),
          kind: 'stream_delta',
          content: textDelta,
          sessionId,
          provider: PROVIDER,
          sequence: stepIndex,
          providerRowKey: buildAntigravityAssistantRowKey(stepIndex),
        }));
      }

      // An invocation that created agents: one `Agent` card per agent.
      for (const agent of extractAntigravitySubagents(step)) {
        messages.push(createAntigravityAgentRow({
          sessionId,
          toolId: agent.toolUseId,
          spec: agent,
          sequence: stepIndex,
        }));
      }

      // The spawn call is drawn by its Agent cards, one per created agent
      // (above); a raw tool row beside them would be a duplicate that history,
      // which drops the call, never shows.
      const isSpawnCall = stepType === 'tool' && readOptionalString(step.tool_name) === ANTIGRAVITY_SPAWN_TOOL;

      // Tool use initiation
      if (stepType === 'tool' && state === 'ACTIVE' && !isSpawnCall) {
        const toolName = readOptionalString(step.tool_name) || 'tool';
        const toolInfo = readObjectRecord(step.tool_info);
        const parameters = normalizeAntigravityToolArgs(toolInfo?.parameters ?? {});
        const toolId = buildAntigravityToolId(stepIndex, null);
        const card = toAskUserQuestionCard(toolName, parameters);

        messages.push(createNormalizedMessage({
          id: buildAntigravityToolRowId(sessionId, toolId),
          kind: 'tool_use',
          toolName: card.toolName,
          toolInput: card.toolInput,
          toolId,
          sessionId,
          provider: PROVIDER,
          sequence: stepIndex,
        }));
      }

      // Tool result completion or error
      if (stepType === 'tool' && (state === 'DONE' || state === 'ERROR') && !isSpawnCall) {
        const toolInfo = readObjectRecord(step.tool_info);
        const toolId = buildAntigravityToolId(stepIndex, null);
        const output = readOptionalString(toolInfo?.output) ?? '';
        const isError = state === 'ERROR';

        messages.push(createNormalizedMessage({
          id: `${buildAntigravityToolRowId(sessionId, toolId)}_result`,
          kind: 'tool_result',
          toolId,
          content: isError ? (readToolErrorMessage(toolInfo?.error) ?? 'Tool execution error') : unwrapSystemMessageContent(output),
          isError,
          sessionId,
          provider: PROVIDER,
          sequence: stepIndex,
        }));
      }

      return messages;
    }

    // 3. Live stream-json event: result
    if (raw.event === 'result' && raw.result) {
      const resultData = readObjectRecord(raw.result);
      const usageData = readObjectRecord(resultData?.usage);
      const totalTokens = typeof usageData?.total_tokens === 'number' ? usageData.total_tokens : undefined;

      const completeMsg = createNormalizedMessage({
        id: generateMessageId(PROVIDER),
        kind: 'complete',
        sessionId,
        provider: PROVIDER,
        tokens: totalTokens,
      });

      messages.push(completeMsg);
      return messages;
    }

    return messages;
  }

  /**
   * Fetches and paginates history from transcript.jsonl log files.
   *
   * Transcripts live under brain/<provider-native conversation id>, while
   * this method is addressed with the stable app session id; the
   * provider-native id arrives via options and must win over the positional
   * fallback (app-created sessions have distinct ids).
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;
    const transcriptPath = findTranscriptPath(providerSessionId);

    if (!transcriptPath) {
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    try {
      const canonicalRows = await readCanonicalAntigravityTranscript(providerSessionId);
      const errorRows = planAntigravityErrorRows(canonicalRows.map((row) => row.entry));
      const normalizedMessages: NormalizedMessage[] = [];
      let nextUnpaired = 0;
      // Agents each `invoke_subagent` call created, by the call's id. The
      // call declares roles and prompts; the conversation ids (which name
      // the cards) only arrive with the receipt on the following step.
      const spawnCalls = new Map<string, { rows: NormalizedMessage[]; receipt?: string }>();

      for (let i = 0; i < canonicalRows.length; i++) {
        try {
          const { entry, contentCompleteness } = canonicalRows[i];
          const type = readOptionalString(entry.type);
          const source = readOptionalString(entry.source);
          const rawContent = readOptionalString(entry.content) ?? '';
          const createdAt = readOptionalString(entry.created_at) ?? new Date().toISOString();
          const nativeStepIndex = typeof entry.step_index === 'number' ? entry.step_index : undefined;
          const stepIndex = nativeStepIndex ?? i;
          const baseId = `msg_${sessionId}_${stepIndex}`;

          // User prompt
          if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
            const visiblePrompt = parseVisibleAntigravityUserPrompt(rawContent, contentCompleteness);
            if (visiblePrompt) {
              normalizedMessages.push(createNormalizedMessage({
                id: baseId,
                sessionId,
                timestamp: createdAt,
                provider: PROVIDER,
                kind: 'text',
                role: 'user',
                content: visiblePrompt.text,
                transcriptAnchorId: Number.isSafeInteger(nativeStepIndex) && stepIndex >= 0 ? `step-${stepIndex}` : undefined,
                botContextBadge: visiblePrompt.badge,
                images: visiblePrompt.images.length > 0 ? visiblePrompt.images : undefined,
                files: visiblePrompt.files.length > 0 ? visiblePrompt.files : undefined,
                sequence: stepIndex,
              }));
            }
            continue;
          }

          // Engine retry failures. agy logs one ERROR_MESSAGE per attempt;
          // a turn that eventually replied must stay silent (live never
          // showed those attempts), and a turn that died on errors collapses
          // into one error row — the failure the live error frame reported
          // but history previously dropped.
          if (type === 'ERROR_MESSAGE') {
            if (errorRows.skip.has(i)) continue;
            const attempts = errorRows.emitAt.get(i) ?? 1;
            const errorText = readOptionalString(entry.error) ?? 'Antigravity engine reported an error.';
            normalizedMessages.push(createNormalizedMessage({
              id: `${baseId}_error`,
              sessionId,
              timestamp: createdAt,
              provider: PROVIDER,
              kind: 'error',
              content: attempts > 1 ? `${errorText} (failed after ${attempts} attempts)` : errorText,
              sequence: stepIndex,
            }));
            continue;
          }

          // A checkpoint is a compaction; its content is the summary the
          // conversation continues from, folded into the row by the client.
          if (type === 'CHECKPOINT') {
            normalizedMessages.push(createCompactionMessage({
              id: `${baseId}_compact`,
              sessionId,
              timestamp: createdAt,
              provider: PROVIDER,
              phase: readOptionalString(entry.status) === 'ERROR' ? 'failed' : 'done',
            }));
            if (rawContent.trim()) {
              normalizedMessages.push(createNormalizedMessage({
                id: `${baseId}_summary`,
                sessionId,
                timestamp: createdAt,
                provider: PROVIDER,
                kind: 'text',
                role: 'assistant',
                content: rawContent,
                isCompactSummary: true,
                sequence: stepIndex,
              }));
            }
            continue;
          }

          // Planner entries carry tool invocations, reasoning, and/or the assistant's
          // reply text. Real transcripts emit replies as PLANNER_RESPONSE.
          if (type === 'PLANNER_RESPONSE') {
            if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
              normalizedMessages.push(createNormalizedMessage({
                id: `msg_${providerSessionId}_${stepIndex}_thinking`, sessionId, timestamp: createdAt, provider: PROVIDER,
                kind: 'thinking', content: entry.thinking, sequence: stepIndex,
              }));
            }

            if (rawContent) {
              const cleanedContent = cleanAntigravityMessageContent(rawContent, 'assistant');
              if (cleanedContent) {
                normalizedMessages.push(createNormalizedMessage({
                  id: baseId,
                  sessionId,
                  timestamp: createdAt,
                  provider: PROVIDER,
                  kind: 'text',
                  role: 'assistant',
                  content: cleanedContent,
                  sequence: stepIndex,
                  providerRowKey: buildAntigravityAssistantRowKey(nativeStepIndex),
                  contentCompleteness,
                }));
              }
            }

            if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
              for (let t = 0; t < entry.tool_calls.length; t++) {
                const tc = entry.tool_calls[t] as AnyRecord;
                const toolName = readOptionalString(tc?.name) || 'tool';
                const args = normalizeAntigravityToolArgs(tc?.args ?? {});
                // Both transports must name this call the same way, or the
                // live card and the persisted one render side by side. Live
                // reports the tool at its own step, which is the step after
                // the planner entry that declared it, plus this call's
                // position when a planner entry batches several tools. This
                // also binds an agent receipt after neighboring tool results.
                const toolId = buildAntigravityToolId(nativeStepIndex, t);

                if (toolName === ANTIGRAVITY_SPAWN_TOOL) {
                  // Provisional ids by position; `settleSpawnCalls` swaps in
                  // the conversation ids once the receipt names them.
                  const rows = readInvokedAgentSpecs(tc?.args).map((spec, position) => createAntigravityAgentRow({
                    sessionId,
                    toolId: buildAntigravityAgentToolId(toolId, String(position)),
                    spec,
                    timestamp: createdAt,
                    sequence: stepIndex,
                  }));
                  normalizedMessages.push(...rows);
                  spawnCalls.set(toolId, { rows });
                  continue;
                }

                normalizedMessages.push(createNormalizedMessage({
                  id: buildAntigravityToolRowId(sessionId, toolId),
                  sessionId,
                  timestamp: createdAt,
                  provider: PROVIDER,
                  kind: 'tool_use',
                  ...toAskUserQuestionCard(toolName, args),
                  toolId,
                  sequence: stepIndex,
                }));
              }
            }
            continue;
          }

          // Remaining MODEL entries are tool results (RUN_COMMAND, VIEW_FILE,
          // CODE_ACTION, LIST_DIRECTORY, GREP_SEARCH, ...) or GENERIC
          // background-task output. Rows reach here in step order, so pairing
          // each with the oldest tool_use still missing its result is exact.
          if (source === 'MODEL' && rawContent) {
            // The receipt of an `invoke_subagent` call belongs to its agents'
            // cards, never to another call as its result.
            const spawnCall = nativeStepIndex === undefined
              ? undefined
              : spawnCalls.get(buildAntigravityToolId(nativeStepIndex, null));
            if (spawnCall && !spawnCall.receipt && SPAWN_RECEIPT_PATTERN.test(rawContent)) {
              spawnCall.receipt = rawContent;
              continue;
            }

            // The list is append-only until all receipts are attached. Advance once per
            // row rather than rescanning text and settled calls for each incoming result.
            let pendingToolUse: NormalizedMessage | undefined;
            while (nextUnpaired < normalizedMessages.length) {
              const row = normalizedMessages[nextUnpaired++];
              if (row.kind === 'tool_use' && !row.toolResult && row.toolName !== SUBAGENT_TOOL_NAME) {
                pendingToolUse = row;
                break;
              }
            }
            if (pendingToolUse) {
              pendingToolUse.toolResult = {
                content: cleanAntigravityMessageContent(rawContent, 'tool_result'),
                isError: entry.status === 'ERROR'
                  || (typeof entry.exit_code === 'number' && entry.exit_code !== 0),
              };
              continue;
            }

            // Nothing to pair with. Genuine background-task status is surfaced
            // as assistant text, but raw tool output must never be: that is a
            // pairing miss, and rendering it dumps the tool's payload into the
            // conversation as if the model had written it.
            const cleanedContent = cleanAntigravityMessageContent(rawContent, 'assistant');
            if (cleanedContent && !looksLikeToolResultPayload(cleanedContent)) {
              normalizedMessages.push(createNormalizedMessage({
                id: baseId,
                sessionId,
                timestamp: createdAt,
                provider: PROVIDER,
                kind: 'text',
                role: 'assistant',
                content: cleanedContent,
                sequence: stepIndex,
              }));
            }
          }
        } catch {
          // Ignore corrupted lines
        }
      }

      if (spawnCalls.size) {
        await this.settleSpawnCalls(sessionId, providerSessionId, spawnCalls, canonicalRows.map((row) => readOptionalString(row.entry.content) ?? ''));
      }

      overlayStoredTurnFailure(sessionId, normalizedMessages);

      const total = normalizedMessages.length;
      const { page, hasMore } = sliceTailPage(normalizedMessages, limit, offset);

      let tokenUsage: unknown = undefined;
      const brainDir = path.resolve(transcriptPath, '../../..');
      const tokenUsagePath = path.join(brainDir, 'token_usage.json');
      if (fs.existsSync(tokenUsagePath)) {
        try {
          const rawUsage = await readFile(tokenUsagePath, 'utf8');
          const parsedUsage = JSON.parse(rawUsage);
          const usageRecord = readObjectRecord(parsedUsage);
          const realContextWindow = readAntigravityConversationContextWindow(providerSessionId)?.maxContextTokens ?? null;
          tokenUsage = usageRecord && realContextWindow !== null
            ? { ...usageRecord, total: realContextWindow }
            : parsedUsage;
        } catch {
          // Fall back gracefully
        }
      }

      return {
        messages: page,
        total,
        hasMore,
        offset,
        limit,
        tokenUsage,
      };
    } catch (error) {
      if (error instanceof ProviderDisplayAssetError) throw error;
      console.warn(`[AntigravitySessions] Failed to load history for ${sessionId}:`, error);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
  }

  /**
   * Names each agent card after its conversation and publishes the agent's
   * outcome and work on it.
   *
   * The engine records an agent finishing only as the report the agent sends
   * its parent, so a report means `completed` and carries the agent's answer.
   * An agent with no report is `running` only while this server's `agy`
   * process still tracks it; otherwise the process that ran it is gone and the
   * card must not spin forever, so it reads `stopped`.
   */
  private async settleSpawnCalls(
    sessionId: string,
    providerSessionId: string,
    spawnCalls: Map<string, { rows: NormalizedMessage[]; receipt?: string }>,
    rawContents: string[],
  ): Promise<void> {
    const reports = readAgentReports(rawContents);
    for (const [callToolId, call] of spawnCalls) {
      // No receipt yet means the run that created these agents is still in
      // flight: the live stream already named the cards by conversation id, so
      // adopt those ids (and their running status) or a refresh would draw a
      // second, differently named set.
      const conversationIds = call.receipt === undefined
        ? readTrackedAgentIds(callToolId, [sessionId, providerSessionId])
        : parseCreatedSubagentIds(call.receipt);
      for (const [position, row] of call.rows.entries()) {
        const conversationId = conversationIds[position];
        if (conversationId) {
          row.toolId = buildAntigravityAgentToolId(callToolId, conversationId);
          row.id = buildAntigravityToolRowId(sessionId, row.toolId);
        }
        const input = readObjectRecord(row.toolInput);
        const report = conversationId ? reports.get(conversationId.toLowerCase()) : undefined;
        // One judgement for live and history: a report or the agent's own
        // transcript says how it ended; an agent this server's `agy` still
        // tracks is running until its report or the turn result settles it.
        const status: SubagentInfo['status'] = !conversationId
          ? 'stopped'
          : report !== undefined
            ? 'completed'
            : antigravityBackgroundWork.has(conversationId)
              ? 'running'
              : judgeAntigravityAgent(conversationId);
        const subagent: SubagentInfo = {
          id: conversationId ?? String(row.toolId),
          name: readOptionalString(input?.subagent_type),
          type: readOptionalString(input?.subagent_type),
          description: readOptionalString(input?.description),
          status,
        };
        if (report !== undefined) {
          row.toolResult = { content: report, isError: false };
        }
        if (conversationId) {
          const activity = await this.readAgentActivity(conversationId);
          if (activity.length > 0) {
            row.subagentTools = activity.map(truncateSubagentActivity);
            subagent.activityCount = activity.length;
          }
        }
        row.subagent = subagent;
      }
    }
  }

  /** The agent's own transcript as a subagent timeline: its text and tool calls. */
  private async readAgentActivity(conversationId: string): Promise<SubagentActivity[]> {
    const { messages } = await this.fetchHistory(conversationId, {});
    const activity: SubagentActivity[] = [];
    for (const message of messages) {
      if (message.kind === 'tool_use') {
        activity.push({
          kind: 'tool',
          timestamp: message.timestamp,
          toolId: message.toolId,
          toolName: message.toolName,
          toolInput: message.toolInput,
          toolResult: message.toolResult ?? null,
        });
      } else if (message.kind === 'text' && message.role === 'assistant') {
        activity.push({ kind: 'text', timestamp: message.timestamp, content: message.content });
      }
    }
    return activity;
  }

  /**
   * Reads the token usage for one Antigravity session.
   *
   * Consumer: the provider token-usage service. A persisted
   * `token_usage.json` in the session's brain directory wins (written by the
   * quota feature with exact counters); otherwise usage is parsed from the
   * transcript. The transcript is located via the app row's indexed
   * `jsonl_path` when it still exists, then via the brain directory lookup.
   */
  async getTokenUsage(input: ProviderSessionUsageInput): Promise<ProviderTokenUsageResult> {
    const indexedFilePath = input.jsonlPath && fs.existsSync(input.jsonlPath)
      ? input.jsonlPath
      : null;
    const sessionFilePath = indexedFilePath ?? findTranscriptPath(input.nativeSessionId);

    if (!sessionFilePath) {
      throw new AppError(`Antigravity session file for "${input.appSessionId}" was not found.`, {
        code: 'ANTIGRAVITY_SESSION_FILE_NOT_FOUND',
        statusCode: 404,
      });
    }

    const realContextWindow = readAntigravityConversationContextWindow(input.nativeSessionId)?.maxContextTokens ?? null;

    // Check for persisted token_usage.json in session's brain directory
    const brainDir = path.resolve(sessionFilePath, '../../..');
    const tokenUsagePath = path.join(brainDir, 'token_usage.json');
    if (fs.existsSync(tokenUsagePath)) {
      try {
        const usageRaw = await readFile(tokenUsagePath, 'utf8');
        const usageJson = JSON.parse(usageRaw) as ProviderTokenUsageResult | null;
        // Older builds persisted the turn-wide result sum (without a
        // `cumulative` block), which can exceed the window; such a snapshot is
        // not a context reading, so skip it. Modern snapshots carry `cumulative`
        // and may legitimately nudge slightly past the compaction threshold
        // (e.g. 515K / 512K) right before compaction triggers.
        const overflowsWindow = typeof usageJson?.total === 'number'
          && usageJson.total > 0
          && !usageJson.cumulative
          && usageJson.used > usageJson.total;
        if (usageJson && typeof usageJson.used === 'number' && !overflowsWindow) {
          return realContextWindow !== null
            ? { ...usageJson, total: realContextWindow }
            : usageJson;
        }
      } catch {
        // Fall back to reading the transcript file.
      }
    }

    const transcriptUsage = await readAntigravityTokenUsage(sessionFilePath);
    return realContextWindow !== null
      ? { ...transcriptUsage, total: realContextWindow }
      : transcriptUsage;
  }

  /**
   * Cleans up Antigravity native storage (summary DB row, brain directory, and conversations directory).
   */
  listStorageRoots(): string[] {
    return [...getAntigravityBrainRoots(), path.join(getAntigravityDataRoot(), 'conversations')];
  }

  listSessionArtifactDirs(nativeSessionId: string): string[] {
    if (!/^[a-zA-Z0-9_-]+$/.test(nativeSessionId)) {
      return [];
    }
    return getAntigravityBrainRoots().map((brainRoot) => path.join(brainRoot, nativeSessionId));
  }

  async measureSessionStorage(nativeSessionIds: string[]): Promise<Map<string, number>> {
    const dataRoot = getAntigravityDataRoot();
    const sizes = new Map<string, number>();
    for (const nativeSessionId of nativeSessionIds) {
      const safeId = sanitizeLeafDirectoryName(nativeSessionId, 'antigravity session id');
      const paths = [
        ...getAntigravityBrainRoots().map((brainRoot) => path.join(brainRoot, safeId)),
        path.join(dataRoot, 'conversations', `${safeId}.db`),
        path.join(dataRoot, 'conversations', safeId),
      ];
      const bytes = await Promise.all(paths.map(measurePathBytes));
      sizes.set(nativeSessionId, bytes.reduce((total, value) => total + value, 0));
    }
    return sizes;
  }

  async cleanupSession(nativeSessionId: string, jsonlPath?: string | null): Promise<boolean> {
    let removed = false;

    if (jsonlPath) {
      if (await removePathIfExists(jsonlPath)) {
        removed = true;
      }
    }

    const summariesDbPath = getAntigravitySummariesDbPath();
    if (fs.existsSync(summariesDbPath)) {
      let db: Database.Database | null = null;
      try {
        db = new Database(summariesDbPath);
        const res = db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(nativeSessionId);
        if (res.changes > 0) {
          removed = true;
        }
        const auxiliaryTables = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('conversations_fts', 'conversation_parents')",
          )
          .all() as Array<{ name: string }>;
        for (const { name } of auxiliaryTables) {
          db.prepare(`DELETE FROM ${name} WHERE conversation_id = ?`).run(nativeSessionId);
        }
      } catch (err) {
        console.warn('[AntigravitySessions] Failed to delete Antigravity summary row:', err);
      } finally {
        if (db) {
          db.close();
        }
      }
    }

    // The engine rebuilds `conversation_summaries.db` from its durable store on
    // every startup, so the database row alone does not keep the session gone.
    if (nativeSessionId && pruneAntigravityDurableStores(new Set([nativeSessionId]))) {
      removed = true;
    }

    if (nativeSessionId) {
      try {
        const safeId = sanitizeLeafDirectoryName(nativeSessionId, 'antigravity session id');
        const dataRoot = getAntigravityDataRoot();

        // 1. Clean up brain directories (current and legacy roots)
        for (const brainRoot of getAntigravityBrainRoots()) {
          const brainDir = path.join(brainRoot, safeId);
          if (await removePathIfExists(brainDir)) {
            removed = true;
          }
        }

        // 2. Clean up conversation DB files (.db, .db-wal, .db-shm) and directories if any
        const convDbPath = path.join(dataRoot, 'conversations', `${safeId}.db`);
        if (await removePathIfExists(convDbPath)) {
          removed = true;
        }
        await removePathIfExists(`${convDbPath}-wal`);
        await removePathIfExists(`${convDbPath}-shm`);

        const convDir = path.join(dataRoot, 'conversations', safeId);
        if (await removePathIfExists(convDir)) {
          removed = true;
        }

        // 3. Clean up lock files in presence/
        const lockPath = path.join(dataRoot, 'presence', `${safeId}.lock`);
        if (await removePathIfExists(lockPath)) {
          removed = true;
        }
      } catch {
        // Skip if safeId is invalid
      }
    }

    return removed;
  }

  /**
   * Resolves the last user turn anchor to keep when the prompt named by
   * `anchorId` (`step-N`) is edited.
   *
   * Antigravity's native ACP `session/fork` (`_meta.jetbrains.air.fork.messageId`)
   * keeps the entire turn started by the given user step (including its tool
   * calls and final reply), so keeping through the previous visible user turn
   * drops the edited turn and everything after it. Editing the first prompt
   * returns `resumeThroughId: null` so the session starts over.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.provider_session_id || !ANTIGRAVITY_STEP_ANCHOR_PATTERN.test(anchorId)) {
      return { found: false, resumeThroughId: null };
    }

    const canonicalRows = await readCanonicalAntigravityTranscript(session.provider_session_id);
    const userAnchors: string[] = [];
    for (const { entry, contentCompleteness } of canonicalRows) {
      const type = readOptionalString(entry.type);
      const source = readOptionalString(entry.source);
      if (type !== 'USER_INPUT' && source !== 'USER_EXPLICIT') continue;
      const nativeStepIndex = typeof entry.step_index === 'number' ? entry.step_index : undefined;
      if (!Number.isSafeInteger(nativeStepIndex) || nativeStepIndex! < 0) continue;
      const rawContent = readOptionalString(entry.content) ?? '';
      if (!parseVisibleAntigravityUserPrompt(rawContent, contentCompleteness)) continue;
      userAnchors.push(`step-${nativeStepIndex}`);
    }

    const anchorIndex = userAnchors.indexOf(anchorId);
    if (anchorIndex < 0) {
      return { found: false, resumeThroughId: null };
    }

    return {
      found: true,
      resumeThroughId: anchorIndex === 0 ? null : userAnchors[anchorIndex - 1],
    };
  }

  /**
   * Rewinds an Antigravity session before an edited prompt is sent by branching
   * through native ACP `session/fork` (or detaching when editing the first
   * prompt) and retiring the superseded native conversation id.
   */
  async rewindSession(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    const supersededConversationId = session?.provider_session_id;
    if (!session || !supersededConversationId) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'EDIT_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    // Reject if a background command or pending card is still active, and wait
    // for any idle resident ACP process to exit before forking or detaching.
    await releaseActiveAntigravityResidentSession(sessionId);

    if (keepThroughId === null) {
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: supersededConversationId,
        provider: PROVIDER,
        sessionId,
        jsonlPath: session.jsonl_path ?? null,
      });
      sessionsDb.detachProviderSession(sessionId);
      return;
    }

    const fork = await antigravityFork.forkSession({
      providerSessionId: supersededConversationId,
      jsonlPath: session.jsonl_path ?? '',
      projectPath: session.project_path ?? '',
      upToAnchorId: keepThroughId,
    });

    try {
      // The native ACP fork takes a round trip; if the app session was deleted
      // or already moved elsewhere in the meantime, roll back the orphan fork.
      const current = sessionsDb.getSessionById(sessionId);
      if (!current || current.provider_session_id !== supersededConversationId) {
        throw new AppError('Session was not found.', {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: supersededConversationId,
        provider: PROVIDER,
        sessionId,
        jsonlPath: session.jsonl_path ?? null,
      });
      sessionsDb.repointSessionToProviderSession(sessionId, {
        providerSessionId: fork.providerSessionId,
        jsonlPath: fork.jsonlPath || null,
      });
    } catch (error) {
      await this.cleanupSession(fork.providerSessionId).catch((cleanupError: unknown) => {
        console.error('[AntigravitySessions] Could not remove uncommitted edit fork:', cleanupError);
      });
      throw error;
    }
  }

  /**
   * Cleans up Antigravity native storage for an entire project path.
   */
  async cleanupProjectStorage(projectPath: string): Promise<void> {
    const normalizedPath = normalizeProjectPath(projectPath);
    if (!normalizedPath || normalizedPath === path.parse(normalizedPath).root) {
      return;
    }

    const summariesDbPath = getAntigravitySummariesDbPath();
    const matchingConversationIds: string[] = [];
    if (fs.existsSync(summariesDbPath)) {
      let db: Database.Database | null = null;
      try {
        db = new Database(summariesDbPath);
        const rows = db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').all() as Array<{
          conversation_id: string;
          workspace_uris: string | null;
        }>;

        for (const row of rows) {
          if (!row.workspace_uris) {
            continue;
          }
          const ws = parseAntigravityWorkspacePath(row.workspace_uris);
          if (ws && normalizeProjectPath(ws) === normalizedPath) {
            matchingConversationIds.push(row.conversation_id);
            db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(row.conversation_id);
          }
        }
      } catch (err) {
        console.warn('[AntigravitySessions] Failed to clean up Antigravity workspace summaries:', err);
      } finally {
        if (db) {
          db.close();
        }
      }
    }

    const dataRoot = getAntigravityDataRoot();
    const brainRoots = getAntigravityBrainRoots();
    pruneAntigravityDurableStores(new Set(matchingConversationIds));
    for (const convId of matchingConversationIds) {
      try {
        const safeId = sanitizeLeafDirectoryName(convId, 'conversation id');
        for (const brainRoot of brainRoots) {
          await removePathIfExists(path.join(brainRoot, safeId));
        }

        const convDbPath = path.join(dataRoot, 'conversations', `${safeId}.db`);
        await removePathIfExists(convDbPath);
        await removePathIfExists(`${convDbPath}-wal`);
        await removePathIfExists(`${convDbPath}-shm`);
        await removePathIfExists(path.join(dataRoot, 'conversations', safeId));
        await removePathIfExists(path.join(dataRoot, 'presence', `${safeId}.lock`));
      } catch {
        // Ignore invalid leaf directory names
      }
    }
  }
}
