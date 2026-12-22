import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * Canonical MCP tool result shape produced by the backend normalization layer
 * (`codex-thread-items`, `message-unification`, and `chat-session-writer`) so
 * frontend renderers consume one uniform `{ content, isError, toolUseResult }`
 * contract regardless of which engine executed the MCP call.
 */
export type NormalizedMcpToolResult = {
  content: string;
  isError: boolean;
  toolUseResult?: unknown;
};

/**
 * Built-in managed MCP tool names that some engines report without the
 * `mcp__<server>__` prefix.
 */
const MANAGED_MCP_TOOL_NAMES = new Set([
  'bot_profile_propose',
  'bot_state_patch',
  'bot_memory_retain',
  'bot_memory_search',
  'bot_memory_invalidate',
  'bot_memory_rebuild',
]);

/** Allowed top-level keys on a standard MCP `CallToolResult` envelope. */
const MCP_ENVELOPE_KEYS = new Set([
  'content',
  'structuredContent',
  'structured_content',
  'isError',
  '_meta',
]);

/** Returns true when a tool name belongs to an MCP server call. */
export function isMcpToolName(toolName: string | null | undefined): boolean {
  if (typeof toolName !== 'string' || !toolName) {
    return false;
  }
  return toolName.startsWith('mcp__') || MANAGED_MCP_TOOL_NAMES.has(toolName);
}

function sortJsonKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
}

function containsJsonNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    return true;
  }
  return value !== null && typeof value === 'object' && Object.values(value).some(containsJsonNumber);
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function tryParseJsonObject(raw: string): AnyRecord | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    return readObjectRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function isPureTextBlock(block: unknown): block is { type: 'text'; text: string } {
  const record = readObjectRecord(block);
  if (!record || record.type !== 'text' || typeof record.text !== 'string') {
    return false;
  }
  return Object.keys(record).every((key) => key === 'type' || key === 'text' || record[key] == null);
}

function isMcpCallToolResultEnvelope(record: AnyRecord): boolean {
  const nonNullKeys = Object.keys(record).filter((key) => record[key] != null);
  if (nonNullKeys.length === 0) {
    return false;
  }
  if (!nonNullKeys.every((key) => MCP_ENVELOPE_KEYS.has(key))) {
    return false;
  }
  return (
    Array.isArray(record.content)
    || record.structuredContent != null
    || record.structured_content != null
    || typeof record.isError === 'boolean'
  );
}

/**
 * Returns true when `text` carries the exact same JSON value as `structured`,
 * guaranteeing that flattening the MCP wrapper to `text` loses no information
 * (including unsafe 64-bit integers or high-precision decimals).
 */
function textRepeatsStructured(text: string, structured: unknown): boolean {
  const trimmed = text.trim();
  if (trimmed === JSON.stringify(structured)) {
    return true;
  }
  const parsedText = tryParseJson(trimmed);
  if (parsedText === undefined) {
    return false;
  }
  if (containsJsonNumber(parsedText) || containsJsonNumber(structured)) {
    return false;
  }
  return JSON.stringify(parsedText, sortJsonKeys) === JSON.stringify(structured, sortJsonKeys);
}

function normalizeMcpValue(
  rawValue: unknown,
  isError: boolean,
  existingToolUseResult: unknown,
  depth: number,
): NormalizedMcpToolResult {
  if (rawValue == null) {
    return {
      content: '',
      isError,
      ...(existingToolUseResult !== undefined ? { toolUseResult: existingToolUseResult } : {}),
    };
  }

  const rawString = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
  const candidate = typeof rawValue === 'string' ? tryParseJson(rawValue) : rawValue;

  // Flat MCP content block array: `[{ type: 'text', text: '...' }, ...]`
  if (Array.isArray(candidate) && candidate.length > 0 && candidate.every(isPureTextBlock)) {
    const joinedText = candidate.map((block) => block.text).join('\n');
    if (depth < 2) {
      const inner = tryParseJson(joinedText);
      const innerRecord = readObjectRecord(inner);
      if (innerRecord && isMcpCallToolResultEnvelope(innerRecord)) {
        return normalizeMcpValue(innerRecord, isError, existingToolUseResult, depth + 1);
      }
    }
    const structured = existingToolUseResult !== undefined
      ? existingToolUseResult
      : tryParseJsonObject(joinedText) ?? undefined;
    return {
      content: joinedText,
      isError,
      ...(structured !== undefined ? { toolUseResult: structured } : {}),
    };
  }

  const record = readObjectRecord(candidate);
  if (record && isMcpCallToolResultEnvelope(record)) {
    const mergedIsError = isError || record.isError === true;
    const structuredRaw = record.structuredContent ?? record.structured_content;
    const hasStructured = structuredRaw != null;
    const hasMeta = record._meta != null;

    if (Array.isArray(record.content) && record.content.length > 0) {
      const allPureText = record.content.every(isPureTextBlock);
      if (allPureText) {
        const joinedText = record.content.map((block) => block.text).join('\n');
        // Unwrap nested envelopes if an engine double-wrapped an MCP result.
        if (!hasStructured && !hasMeta && depth < 2) {
          const inner = tryParseJson(joinedText);
          const innerRecord = readObjectRecord(inner);
          if (innerRecord && isMcpCallToolResultEnvelope(innerRecord)) {
            return normalizeMcpValue(innerRecord, mergedIsError, existingToolUseResult, depth + 1);
          }
        }
        const resolvedStructured = existingToolUseResult !== undefined
          ? existingToolUseResult
          : hasStructured
            ? structuredRaw
            : tryParseJsonObject(joinedText) ?? undefined;
        const canFlattenText = !hasMeta && (!hasStructured || textRepeatsStructured(joinedText, structuredRaw));
        return {
          content: canFlattenText ? joinedText : rawString,
          isError: mergedIsError,
          ...(resolvedStructured !== undefined ? { toolUseResult: resolvedStructured } : {}),
        };
      }

      // Non-text blocks (e.g. inline images or resource_link) stay verbatim in `content`
      // so asset references and non-text metadata are never lost.
      const resolvedStructured = existingToolUseResult !== undefined
        ? existingToolUseResult
        : hasStructured
          ? structuredRaw
          : undefined;
      return {
        content: rawString,
        isError: mergedIsError,
        ...(resolvedStructured !== undefined ? { toolUseResult: resolvedStructured } : {}),
      };
    }

    if (hasStructured) {
      const resolvedStructured = existingToolUseResult !== undefined ? existingToolUseResult : structuredRaw;
      const fallbackContent = typeof record.content === 'string' && record.content
        ? record.content
        : JSON.stringify(structuredRaw);
      return {
        content: hasMeta ? rawString : fallbackContent,
        isError: mergedIsError,
        ...(resolvedStructured !== undefined ? { toolUseResult: resolvedStructured } : {}),
      };
    }

    return {
      content: typeof record.content === 'string' ? record.content : rawString,
      isError: mergedIsError,
      ...(existingToolUseResult !== undefined ? { toolUseResult: existingToolUseResult } : {}),
    };
  }

  // Already-unwrapped JSON object payload (e.g. plain JSON string from a direct MCP adapter).
  if (record && existingToolUseResult === undefined) {
    return {
      content: rawString,
      isError,
      toolUseResult: record,
    };
  }

  return {
    content: rawString,
    isError,
    ...(existingToolUseResult !== undefined ? { toolUseResult: existingToolUseResult } : {}),
  };
}

/**
 * Unwraps engine-specific MCP `toolResult` envelopes (Codex `{ content, structuredContent }`,
 * Claude/ZCode `[{ type: 'text', text }]`, or nested `isError: true` wrappers) into one
 * canonical `{ content, isError, toolUseResult }` shape while remaining lossless for
 * non-text blocks (inline images, resource links) and high-precision JSON numbers.
 */
export function normalizeMcpToolResult(
  rawValue: unknown,
  options: { isError?: boolean; existingToolUseResult?: unknown } = {},
): NormalizedMcpToolResult {
  return normalizeMcpValue(
    rawValue,
    Boolean(options.isError),
    options.existingToolUseResult,
    0,
  );
}
