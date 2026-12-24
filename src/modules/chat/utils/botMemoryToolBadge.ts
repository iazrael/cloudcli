import type {
  BotMemoryRecallBadgeHit,
  BotMemoryToolEntry,
  ChatMessage,
} from '@/shared/types';
import { resolveBotMemoryReadOnlyTool } from '@/modules/chat/tools/configs/managedMcpTools';
import { isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import type { MessageListItem } from '@/modules/chat/utils/toolGrouping';

const MAX_DOCUMENT_PREVIEW_CHARS = 2_400;
const MAX_RAW_OUTPUT_CHARS = 1_200;
const MAX_RECALL_HITS_SHOWN = 12;

function truncatePreview(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readOptionalString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

/**
 * Extracts the structured JSON payload (or plain fallback text) from a normalized
 * MCP `toolResult`, handling `toolUseResult`, stringified JSON `content`, and
 * nested MCP `{ content: [{ type: 'text', text }] }` wrappers.
 */
function extractToolResultPayload(toolResult: ChatMessage['toolResult']): {
  json: Record<string, unknown> | null;
  rawText?: string;
} {
  if (!toolResult) {
    return { json: null };
  }

  const unwrapCandidate = (candidate: unknown): Record<string, unknown> | null => {
    const rec = asRecord(candidate);
    if (!rec) {
      return typeof candidate === 'string' ? tryParseJsonObject(candidate) : null;
    }
    // Unwrap standard MCP CallToolResult `{ content: [{ type: 'text', text: '{...}' }] }`.
    if (Array.isArray(rec.content)) {
      for (const item of rec.content) {
        const entry = asRecord(item);
        if (entry?.type === 'text' && typeof entry.text === 'string') {
          const parsed = tryParseJsonObject(entry.text);
          if (parsed) {
            return parsed;
          }
        }
      }
    }
    return rec;
  };

  if (toolResult.toolUseResult !== undefined) {
    const parsed = unwrapCandidate(toolResult.toolUseResult);
    if (parsed) {
      return { json: parsed };
    }
  }

  if (typeof toolResult.content === 'string') {
    const parsed = tryParseJsonObject(toolResult.content);
    if (parsed) {
      const unwrapped = unwrapCandidate(parsed);
      if (unwrapped) {
        return { json: unwrapped };
      }
    }
    const trimmed = toolResult.content.trim();
    return { json: null, ...(trimmed ? { rawText: trimmed } : {}) };
  }

  if (toolResult.content && typeof toolResult.content === 'object') {
    const unwrapped = unwrapCandidate(toolResult.content);
    if (unwrapped) {
      return { json: unwrapped };
    }
  }

  return { json: null };
}

function parseRecallHits(rawHits: unknown): BotMemoryRecallBadgeHit[] {
  if (!Array.isArray(rawHits)) {
    return [];
  }
  const hits: BotMemoryRecallBadgeHit[] = [];
  for (const item of rawHits) {
    const rec = asRecord(item);
    if (!rec) {
      continue;
    }
    const content = readOptionalString(rec, 'content', 'snippet', 'text');
    if (!content) {
      continue;
    }
    const source = readOptionalString(rec, 'evidenceNote', 'source', 'uri');
    const category = readOptionalString(rec, 'category');
    const score = readOptionalNumber(rec, 'score');
    hits.push({
      content,
      ...(source ? { source } : {}),
      ...(category ? { category } : {}),
      ...(score !== undefined ? { score } : {}),
    });
    if (hits.length >= MAX_RECALL_HITS_SHOWN) {
      break;
    }
  }
  return hits;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

/**
 * Parses a single tool-use message into a structured `BotMemoryToolEntry` when it
 * invokes one of the read-only `cloudcli-bot` lookup tools (`bot_memory_recall`,
 * `bot_memory_read`, `bot_state_get`).
 *
 * Used by `buildTurnBotMemoryBadges` and unit tests.
 */
export function parseBotMemoryToolEntry(message: ChatMessage, fallbackIndex = 0): BotMemoryToolEntry | null {
  if (!message.isToolUse || !message.toolName) {
    return null;
  }
  const resolved = resolveBotMemoryReadOnlyTool(message.toolName, message.toolInput);
  if (!resolved) {
    return null;
  }

  const id = message.toolId || `${resolved.tool}-${fallbackIndex}`;
  const isError = Boolean(message.toolResult?.isError) || message.toolStatus === 'error';
  const hasResult = message.toolResult !== undefined;
  const status: BotMemoryToolEntry['status'] = isError
    ? 'error'
    : hasResult
      ? 'done'
      : 'running';

  const { json, rawText } = extractToolResultPayload(message.toolResult);

  if (resolved.tool === 'bot_memory_recall') {
    const query = readOptionalString(resolved.args, 'query');
    const hits = json && Array.isArray(json.hits) ? parseRecallHits(json.hits) : undefined;
    return {
      id,
      tool: 'bot_memory_recall',
      status,
      ...(query ? { query } : {}),
      ...(hits !== undefined ? { hits } : {}),
      ...(hits === undefined && rawText ? { rawOutput: truncatePreview(rawText, MAX_RAW_OUTPUT_CHARS) } : {}),
    };
  }

  if (resolved.tool === 'bot_memory_read') {
    const argUri = readOptionalString(resolved.args, 'uri');
    const uri = (json ? readOptionalString(json, 'uri') : undefined) ?? argUri;
    const title = json ? readOptionalString(json, 'title') : undefined;
    const found = json && typeof json.found === 'boolean' ? json.found : undefined;
    const fromLine = json ? readOptionalNumber(json, 'fromLine') : readOptionalNumber(resolved.args, 'fromLine');
    const returnedLines = json ? readOptionalNumber(json, 'returnedLines') : undefined;
    const truncated = json && typeof json.truncated === 'boolean' ? json.truncated : undefined;
    const rawDocContent = json && typeof json.content === 'string' ? json.content : undefined;
    return {
      id,
      tool: 'bot_memory_read',
      status,
      ...(uri ? { uri } : {}),
      ...(title ? { title } : {}),
      ...(found !== undefined ? { found } : {}),
      ...(fromLine !== undefined ? { fromLine } : {}),
      ...(returnedLines !== undefined ? { returnedLines } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
      ...(rawDocContent ? { documentContent: truncatePreview(rawDocContent, MAX_DOCUMENT_PREVIEW_CHARS) } : {}),
      ...(!rawDocContent && rawText ? { rawOutput: truncatePreview(rawText, MAX_RAW_OUTPUT_CHARS) } : {}),
    };
  }

  // `bot_state_get`
  const workingState = json ? asRecord(json.workingState) : null;
  const activeGoals = workingState ? readStringArray(workingState.activeGoals) : undefined;
  const blockers = workingState ? readStringArray(workingState.blockers) : undefined;
  const nextWakeupNote = workingState ? readOptionalString(workingState, 'nextWakeupNote') : undefined;
  const totalActiveMemories = json ? readOptionalNumber(json, 'totalActiveMemories') : undefined;
  const recentHits = json && Array.isArray(json.recentMemories)
    ? parseRecallHits(json.recentMemories)
    : undefined;
  return {
    id,
    tool: 'bot_state_get',
    status,
    ...(activeGoals ? { activeGoals } : {}),
    ...(blockers ? { blockers } : {}),
    ...(nextWakeupNote ? { nextWakeupNote } : {}),
    ...(totalActiveMemories !== undefined ? { totalActiveMemories } : {}),
    ...(recentHits && recentHits.length > 0 ? { hits: recentHits } : {}),
    ...(!workingState && rawText ? { rawOutput: truncatePreview(rawText, MAX_RAW_OUTPUT_CHARS) } : {}),
  };
}

function rendersAssistantAvatarHeader(
  item: MessageListItem,
  prevMessage: ChatMessage | null,
): boolean {
  if (isToolGroupItem(item)) {
    const first = item.messages[0];
    if (!first || first.type !== 'assistant') {
      return false;
    }
    const isGrouped = Boolean(
      prevMessage
      && prevMessage.type === first.type
      && (prevMessage.type === 'assistant' || prevMessage.type === 'user' || prevMessage.type === 'error'),
    );
    return !isGrouped;
  }

  if (
    item.type !== 'assistant'
    || item.sideQuestion
    || item.contextCleared
    || item.compact
    || item.isTaskNotification
    || item.isCompactSummary
  ) {
    return false;
  }

  const isGrouped = Boolean(
    prevMessage
    && !prevMessage.sideQuestion
    && prevMessage.type === item.type,
  );
  return !isGrouped;
}

/**
 * Aggregates read-only Bot memory/knowledge tool lookups per assistant turn and
 * attaches each turn's entries to the row index that renders the Bot's avatar
 * header for that turn.
 *
 * Used by `ChatMessagesPane` and `TranscriptExportDocument`.
 */
export function buildTurnBotMemoryBadges(
  items: readonly MessageListItem[],
): Map<number, BotMemoryToolEntry[]> {
  const result = new Map<number, BotMemoryToolEntry[]>();
  let currentHeaderIndex: number | null = null;
  let currentEntries: BotMemoryToolEntry[] = [];
  let prevMessage: ChatMessage | null = null;
  let entrySeq = 0;

  const flushTurn = () => {
    if (currentHeaderIndex !== null && currentEntries.length > 0) {
      result.set(currentHeaderIndex, currentEntries);
    }
    currentHeaderIndex = null;
    currentEntries = [];
  };

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!isToolGroupItem(item) && item.type === 'user' && !item.sideQuestion) {
      flushTurn();
      prevMessage = item;
      continue;
    }

    if (currentHeaderIndex === null && rendersAssistantAvatarHeader(item, prevMessage)) {
      currentHeaderIndex = index;
    }

    if (isToolGroupItem(item)) {
      for (const msg of item.messages) {
        const entry = parseBotMemoryToolEntry(msg, entrySeq++);
        if (entry) {
          currentEntries.push(entry);
        }
      }
      prevMessage = item.messages[item.messages.length - 1] ?? prevMessage;
    } else {
      const entry = parseBotMemoryToolEntry(item, entrySeq++);
      if (entry) {
        currentEntries.push(entry);
      }
      prevMessage = item;
    }
  }

  flushTurn();
  return result;
}
