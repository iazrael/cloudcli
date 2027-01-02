/**
 * Deterministic admission gate for Bot long-term semantic memories.
 *
 * Enforces hard content-hygiene exclusions (ephemeral `/tmp` paths, stray-task cleanup notes,
 * raw stack traces, one-off dated reminders) and routes lower-conviction inferences into the
 * workspace candidate staging pool before they can occupy resident `.bot/MEMORY.md`.
 *
 * Consumers: `bots.service.ts`, `bot-auto-consolidator.service.ts`, `bot-agenda.service.ts`,
 * `bot-memory-dream.service.ts`, and backend tests.
 */

import type {
  BotMemoryCategory,
  BotMemorySourceType,
  BotMemoryTrustLevel,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type BotMemoryGateDecision = {
  action: 'allow' | 'stage' | 'reject';
  reasonCode: string;
  reason: string;
};

// Matches `/tmp/`, `/private/tmp/`, `/var/folders/`, or Windows temp dirs even directly after CJK text,
// while avoiding URLs (`https://.../tmp/`) and nested paths (`/app/tmp/`).
const TEMP_PATH_PATTERN = /(?:^|[^\w./:-])(?:\/(?:private\/)?tmp\/|\/var\/folders\/|C:\\Temp\\|%TEMP%\\)/i;

const EPHEMERAL_CLEANUP_PATTERNS: readonly RegExp[] = [
  /疑似串任务|本次串任务|串任务.*(?:清理|不纳入|忽略|移除)/u,
  /未做过该页面|误建待办|清理误建|按要求不纳入待办并清理/u,
  /^已确认不再跟进「.+」（.*(?:疑似串任务|误建|临时|清理).*）/u,
];

const RAW_STACK_OR_TRANSIENT_ERROR_PATTERN =
  /(?:\bat\s+[\w.<>$]+\s*\([^)]+:\d+:\d+\)|(?:TypeError|ReferenceError|SyntaxError|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\s*[:：])/i;

const PRINCIPLE_SIGNAL_PATTERN =
  /(?:原则|规范|约定|习惯|偏好|一律|统一|默认|禁止|不要|务必|必须|始终|避免|边界|规则|always|never|prefer|convention|rule|policy)/i;

const ONE_OFF_REMINDER_PATTERN =
  /^(?:用户(?:希望|要求)?)?(?:今天|今晚|明天|后天|大后天|下周[一二三四五六日天]|本周[一二三四五六日天]|这周[一二三四五六日天]|下个月\d{1,2}[号日]?).{0,20}(?:记得|提醒|买|查一下|看看|处理|提交|开会|去)/u;

const PURE_VERSION_PROBE_PATTERN =
  /^(?:当前|目前|实测)?(?:[A-Za-z0-9._-]+\s*)?(?:版本(?:号)?|version)\s*(?:为|是|:|：|=)?\s*v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?[。.]?$/iu;

const DIRECT_BYPASS_SOURCES = new Set<BotMemorySourceType>([
  'user_direct',
  'workspace_edit',
  'dream',
  'candidate_promotion',
  'undo',
]);

const POLARITY_OR_SCOPE_TOKEN_PATTERN =
  /(?:禁止|不要|不可|不能|不得|不允许|允许|开启|关闭|启用|停用|跳过|保留|删除|移除|必须|务必|仅|非|无|不|\b(?:always|never|not|no|only|must|allow|forbid|enable|disable|skip|keep|delete|remove)\b)/giu;

const NUMBER_TOKEN_PATTERN = /\d+(?:\.\d+)*/g;
const IDENTIFIER_OR_PATH_PATTERN = /[A-Za-z0-9_./:-]{3,}/g;

/**
 * Valid normalized format for single-value memory slot keys (e.g. `pref:language`, `env:primary_db`).
 * Consumed by `bot-ledger.store.ts` and `bot-memory-gate.ts`.
 */
export const BOT_MEMORY_SLOT_KEY_PATTERN = /^[a-z0-9][a-z0-9:._-]{1,63}$/;

const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Normalizes a candidate `slotKey` to lowercase trimmed format.
 * Returns `undefined` when empty/omitted, or `null` when present but invalid.
 * Consumed by `bot-memory-manager.service.ts`, `bot-memory-candidates.store.ts`,
 * `bots.service.ts`, `bot-agent-extractor.service.ts`, and tests.
 */
export function normalizeBotMemorySlotKey(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  return BOT_MEMORY_SLOT_KEY_PATTERN.test(normalized) ? normalized : null;
}

/**
 * Parses an optional memory expiration timestamp (epoch ms or ISO-8601 date/datetime string).
 * Date-only strings (`YYYY-MM-DD`) resolve to the end of that UTC day (`23:59:59.999Z`).
 * Returns `undefined` when omitted/empty, or `null` when present but unparseable.
 * Consumed by `bot-memory-manager.service.ts`, `bot-memory-candidates.store.ts`,
 * `bots.service.ts`, `bot-agent-extractor.service.ts`, and tests.
 */
export function parseBotMemoryValidUntilMs(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return null;
    }
    return Math.floor(raw);
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const dateOnly = ISO_DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const utcMs = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
    const probe = new Date(utcMs);
    if (
      probe.getUTCFullYear() !== year
      || probe.getUTCMonth() !== month - 1
      || probe.getUTCDate() !== day
    ) {
      return null;
    }
    return utcMs;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

/**
 * Returns whether an optional memory expiration timestamp has elapsed at `nowMs`.
 * Consumed by `bots.service.ts`, `bot-memory-manager.service.ts`, `bot-memory-candidates.store.ts`,
 * `bot-auto-consolidator.service.ts`, `bot-memory-dream.service.ts`, `bot-memory-gate.ts`, and tests.
 */
export function isBotMemoryExpired(
  validUntilMs: number | undefined,
  nowMs: number = Date.now(),
): boolean {
  return validUntilMs !== undefined && validUntilMs <= nowMs;
}

/**
 * Validates and normalizes optional `slotKey` and `validUntilMs` lifecycle fields, throwing
 * a 400 `INVALID_BOT_MEMORY_INPUT` `AppError` on malformed values (or non-future expiry when
 * `requireFutureValidUntil` is enabled).
 * Consumed by `bots.service.ts`, `bot-memory-manager.service.ts`, and tests.
 */
export function parseValidatedBotMemoryLifecycleInput(input: {
  slotKey?: unknown;
  validUntilMs?: unknown;
  requireFutureValidUntil?: boolean;
  nowMs?: number;
}): {
  slotKey?: string;
  validUntilMs?: number;
} {
  const normalizedSlotKey = normalizeBotMemorySlotKey(input.slotKey);
  if (normalizedSlotKey === null) {
    throw new AppError(
      'slotKey must be 2..64 lowercase ASCII characters matching ^[a-z0-9][a-z0-9:._-]{1,63}$ (e.g. pref:language).',
      {
        code: 'INVALID_BOT_MEMORY_INPUT',
        statusCode: 400,
      },
    );
  }
  const parsedValidUntilMs = parseBotMemoryValidUntilMs(input.validUntilMs);
  if (parsedValidUntilMs === null) {
    throw new AppError(
      'validUntilMs must be a valid future timestamp or ISO-8601 date/datetime string.',
      {
        code: 'INVALID_BOT_MEMORY_INPUT',
        statusCode: 400,
      },
    );
  }
  if (input.requireFutureValidUntil && isBotMemoryExpired(parsedValidUntilMs, input.nowMs)) {
    throw new AppError('validUntilMs must be in the future.', {
      code: 'INVALID_BOT_MEMORY_INPUT',
      statusCode: 400,
    });
  }
  return {
    ...(normalizedSlotKey !== undefined ? { slotKey: normalizedSlotKey } : {}),
    ...(parsedValidUntilMs !== undefined ? { validUntilMs: parsedValidUntilMs } : {}),
  };
}

function extractSortedSignatureTokens(text: string, pattern: RegExp): string {
  const matches = text.match(pattern) ?? [];
  return matches.map((item) => item.toLowerCase()).sort().join('|');
}

/**
 * Evaluates whether a piece of text violates hard hygiene rules for durable long-term memory
 * (regardless of whether the destination is core memory or the candidate staging pool).
 * Consumed by `bot-memory-gate.ts`, `bot-agenda.service.ts`, `bot-memory-dream.service.ts`, and tests.
 */
export function checkLongTermMemoryHygiene(content: string): {
  ok: boolean;
  reasonCode: string;
  reason: string;
} {
  const trimmed = content.trim();
  const compact = trimmed.replace(/[\s\p{P}`~]/gu, '');
  if (compact.length < 4) {
    return {
      ok: false,
      reasonCode: 'TOO_SHORT',
      reason: '记忆内容过短，缺乏可复用的事实或规则信息。',
    };
  }

  if (TEMP_PATH_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reasonCode: 'EPHEMERAL_TEMP_PATH',
      reason: '包含临时目录路径（如 /tmp/），属于一次性任务产物，不应写入长期记忆。',
    };
  }

  if (EPHEMERAL_CLEANUP_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return {
      ok: false,
      reasonCode: 'EPHEMERAL_TASK_CLEANUP',
      reason: '属于一次性串任务或误建待办清理说明，无跨会话长期复用价值。',
    };
  }

  if (RAW_STACK_OR_TRANSIENT_ERROR_PATTERN.test(trimmed) && !PRINCIPLE_SIGNAL_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reasonCode: 'TRANSIENT_ERROR_LOG',
      reason: '包含原始错误堆栈或瞬态故障日志且未提炼为长期规则，不应写入长期记忆。',
    };
  }

  if (ONE_OFF_REMINDER_PATTERN.test(trimmed) && !PRINCIPLE_SIGNAL_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reasonCode: 'ONE_OFF_REMINDER',
      reason: '属于带相对时间的一次性提醒或待办，应写入工作台议程（bot_agenda）而非长期记忆。',
    };
  }

  if (PURE_VERSION_PROBE_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reasonCode: 'VERSION_PROBE_NOISE',
      reason: '仅记录瞬态版本号探测结果，无长期规则价值。',
    };
  }

  return {
    ok: true,
    reasonCode: 'OK',
    reason: '通过长期记忆卫生校验。',
  };
}

/**
 * Classifies an incoming long-term memory write into `allow` (write immediately to core ledger),
 * `stage` (hold in `.bot/memory-candidates.json` for cross-session rehearsal or dreaming review),
 * or `reject` (drop noisy/ephemeral content).
 *
 * Consumed by `bots.service.ts`, `bot-auto-consolidator.service.ts`, and unit tests.
 */
export function evaluateLongTermMemoryAdmission(input: {
  content: string;
  category: BotMemoryCategory;
  importance: number;
  sourceType: BotMemorySourceType;
  trustLevel?: BotMemoryTrustLevel;
  supersedesRecordId?: string;
}): BotMemoryGateDecision {
  if (DIRECT_BYPASS_SOURCES.has(input.sourceType)) {
    return {
      action: 'allow',
      reasonCode: 'TRUSTED_CHANNEL',
      reason: '用户直写、梦境整理或候选晋升通道直接放行。',
    };
  }

  if (input.trustLevel === 'untrusted_fallback') {
    return {
      action: 'reject',
      reasonCode: 'UNTRUSTED_FALLBACK',
      reason: '规则兜底抽取结果不可直接写入长期记忆。',
    };
  }

  const hygiene = checkLongTermMemoryHygiene(input.content);
  if (!hygiene.ok) {
    return {
      action: 'reject',
      reasonCode: hygiene.reasonCode,
      reason: hygiene.reason,
    };
  }

  if (input.supersedesRecordId?.trim()) {
    return {
      action: 'allow',
      reasonCode: 'SUPERSEDES_EXISTING',
      reason: '原地更新既有长期记忆，直接放行。',
    };
  }

  if (input.sourceType === 'agenda_resolution') {
    return {
      action: 'allow',
      reasonCode: 'EXPLICIT_AGENDA_DECISION',
      reason: '议程显式决策事实通过卫生校验，直接放行。',
    };
  }

  if (input.sourceType === 'auto_consolidator') {
    if (input.importance >= 5) {
      return {
        action: 'allow',
        reasonCode: 'HIGH_IMPORTANCE_DURABLE',
        reason: '高重要度核心事实或明确用户红线，直接进入长期记忆。',
      };
    }
    return {
      action: 'stage',
      reasonCode: 'STAGE_FOR_REHEARSAL',
      reason: '常规后台增量提取先进入候选观察池，跨会话复现或经梦境提炼后晋升。',
    };
  }

  if (input.sourceType === 'mcp_agent') {
    if (input.importance >= 5) {
      return {
        action: 'allow',
        reasonCode: 'HIGH_IMPORTANCE_MCP',
        reason: '高重要度显式记忆（importance=5）直接进入长期记忆。',
      };
    }
    return {
      action: 'stage',
      reasonCode: 'STAGE_MCP_INFERRED',
      reason: '常规推断记忆（importance=4）先进入候选观察池，跨会话复现或经梦境审核后晋升；若为用户明确要求立即记住的核心规则请使用 importance=5。',
    };
  }

  return {
    action: 'stage',
    reasonCode: 'STAGE_DEFAULT',
    reason: '默认先进入候选观察池等待复现或梦境审核。',
  };
}

/**
 * Checks whether a 1-to-1 dreaming rewrite is a cosmetic no-op (e.g. only stripping a date prefix
 * or tweaking punctuation without real compression, factual/polarity change, or reclassification).
 * Consumed by `bot-memory-dream.service.ts` and unit tests.
 */
export function isCosmeticSingleRecordRewrite(
  original: { content: string; category: BotMemoryCategory },
  replacement: { content: string; category: BotMemoryCategory },
): boolean {
  if (original.category !== replacement.category) {
    return false;
  }

  const stripDiaryDatePrefix = (raw: string): string => raw
    .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/gu, ' ')
    .replace(/(?:已确认|确认|实测|记录)/gu, ' ');

  const origWithoutDate = stripDiaryDatePrefix(original.content);
  const replWithoutDate = stripDiaryDatePrefix(replacement.content);

  // Never treat factual/numeric, path/identifier, or polarity changes as cosmetic rewrites.
  if (
    extractSortedSignatureTokens(origWithoutDate, NUMBER_TOKEN_PATTERN)
    !== extractSortedSignatureTokens(replWithoutDate, NUMBER_TOKEN_PATTERN)
  ) {
    return false;
  }
  if (
    extractSortedSignatureTokens(origWithoutDate, IDENTIFIER_OR_PATH_PATTERN)
    !== extractSortedSignatureTokens(replWithoutDate, IDENTIFIER_OR_PATH_PATTERN)
  ) {
    return false;
  }
  if (
    extractSortedSignatureTokens(origWithoutDate, POLARITY_OR_SCOPE_TOKEN_PATTERN)
    !== extractSortedSignatureTokens(replWithoutDate, POLARITY_OR_SCOPE_TOKEN_PATTERN)
  ) {
    return false;
  }

  const left = origWithoutDate.toLowerCase().replace(/[\s\p{P}`~]/gu, '');
  const right = replWithoutDate.toLowerCase().replace(/[\s\p{P}`~]/gu, '');
  if (!left || !right) {
    return false;
  }
  if (left === right) {
    return true;
  }
  // If replacement significantly compressed the original (<= 65% of original compact length),
  // allow it as genuine distillation rather than cosmetic polish.
  if (right.length <= Math.floor(left.length * 0.65)) {
    return false;
  }
  if (left.length < 2 || right.length < 2) {
    return left === right;
  }
  const leftBigrams = new Map<string, number>();
  for (let i = 0; i + 1 < left.length; i += 1) {
    const bg = left.slice(i, i + 2);
    leftBigrams.set(bg, (leftBigrams.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i + 1 < right.length; i += 1) {
    const bg = right.slice(i, i + 2);
    const count = leftBigrams.get(bg) ?? 0;
    if (count > 0) {
      overlap += 1;
      leftBigrams.set(bg, count - 1);
    }
  }
  const dice = (2 * overlap) / ((left.length - 1) + (right.length - 1));
  return dice >= 0.85;
}
