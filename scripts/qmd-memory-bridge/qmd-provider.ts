/**
 * Read-only external memory adapter for a local `tobi/qmd` HTTP daemon
 * (`qmd mcp --http --daemon`, default loopback port `8181`).
 *
 * - Implements `BotExternalMemoryProvider` with read-only `recall()` and `readDocument()` ONLY
 *   (no `retain` / `invalidate`), so `BotMemoryManager` never fires write requests against QMD.
 * - Supports tiered search modes (`lex` pure BM25, `hybrid` lex+vec without reranker, `deep`
 *   with reranker), collection whitelists, score discounting capped at `0.88`, stable path+heading
 *   record IDs (`qmd:<collection>:<relPath>#<hash8>`), Markdown stripping + 220-char truncation,
 *   same-workspace self-loop filtering, and fail-open degradation on network or payload drift.
 *
 * Consumers: `bot-memory-manager.service.ts`, `markdown-hybrid-index.service.ts`, and Bot tests.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type BridgeMemoryTier = 'semantic' | 'episodic';
export type BridgeMemoryCategory = 'observation' | 'experience' | 'decision' | 'preference';

export type BridgeRecallHit = {
  recordId: string;
  tier: BridgeMemoryTier;
  category: BridgeMemoryCategory;
  content: string;
  importance: number;
  score: number;
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  recordedAtMs: number;
};

export type BridgeDocumentReadResult = {
  uri: string;
  title?: string;
  content: string;
  fromLine: number;
  returnedLines: number;
  truncated: boolean;
};

export type BridgeRecallProvider = {
  readonly id: string;
  readonly recallTimeoutMs?: number;
  recall(
    input: {
      botId: string;
      projectPath: string | null;
      query: string;
      tiers?: BridgeMemoryTier[];
      categories?: BridgeMemoryCategory[];
      limit: number;
      nowMs: number;
    },
    signal?: AbortSignal,
  ): Promise<BridgeRecallHit[]>;
  readDocument?(
    input: {
      uri: string;
      projectPath: string | null;
      fromLine?: number;
      maxLines?: number;
      maxChars?: number;
    },
    signal?: AbortSignal,
  ): Promise<BridgeDocumentReadResult | null>;
  close?(): void;
};

export class BridgeError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, options: { code: string; statusCode: number }) {
    super(message);
    this.name = 'BridgeError';
    this.code = options.code;
    this.statusCode = options.statusCode;
  }
}

type BotMemoryCategory = BridgeMemoryCategory;
type BotMemoryRecallHit = BridgeRecallHit;
type BotExternalDocumentReadResult = BridgeDocumentReadResult;
type BotExternalMemoryProvider = BridgeRecallProvider;
const AppError = BridgeError;

/** Search tier forwarded to `qmd` `POST /query`. Consumed by `qmd-external-memory.provider.ts` and tests. */
type QmdSearchMode = 'lex' | 'hybrid' | 'deep';

/** Configuration for `createQmdExternalMemoryProvider`. */
type QmdExternalMemoryProviderConfig = {
  id?: string;
  baseUrl: string;
  collections?: string[];
  searchMode?: QmdSearchMode;
  timeoutMs?: number;
  scoreDiscount?: number;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** When true, propagate HTTP/network/schema errors instead of degrading fail-open to `[]` (used by connectivity probes). */
  throwOnError?: boolean;
};

/** Default per-request timeout (ms) for QMD and external recall sub-budgets (< 1200ms auto-recall cap). */
export const DEFAULT_QMD_TIMEOUT_MS = 600;

/** Default score multiplier applied to external QMD hits so workspace-local facts stay prioritized. */
export const DEFAULT_QMD_SCORE_DISCOUNT = 0.85;

/** Hard upper bound for calibrated QMD scores so cross-repo references never outrank imp=5 local rules. */
export const MAX_QMD_DISCOUNTED_SCORE = 0.88;

/** Maximum content length (chars) kept per mapped QMD recall hit. */
export const MAX_QMD_CONTENT_CHARS = 220;

const WARNING_THROTTLE_MS = 60_000;
const MAX_QMD_QUERY_CHARS = 400;
const MAX_LEX_SUBQUERIES = 4;
const LEAD_BODY_FETCH_LIMIT = 3;
const LEAD_BODY_FETCH_MAX_LINES = 45;
const LEAD_BODY_CACHE_TTL_MS = 5 * 60_000;
const LEAD_BODY_CACHE_MAX_ENTRIES = 128;
const DEFAULT_READ_MAX_LINES = 120;
const MAX_READ_LINES = 300;
const DEFAULT_READ_MAX_CHARS = 8_000;
const MAX_READ_CHARS = 16_000;
// Reserve 200ms of the 1200ms auto-recall deadline for local results.
const MAX_RECALL_TIMEOUT_MS = 1_000;
const MIN_READ_TIMEOUT_MS = 2_000;
const VALID_CATEGORIES = new Set<BotMemoryCategory>([
  'observation',
  'experience',
  'decision',
  'preference',
]);
const CJK_CHAR_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const CJK_FILLER_SPLIT_REGEX = /(?:请帮我|帮我|请问一下|请问|麻烦|能否|可以|能不能|帮忙|排查一下|看一下|查一下|确认一下|分析一下|总结一下|解释一下|告诉我|怎么回事|怎么样|怎么做|怎么|如何|为什么|什么|一下|这个|那个|这些|那些|哪里|哪个|问题|时候|是否|是不是|有没有|需要|想要|应该|进行|关于|以及|或者|还有|并且|但是|不过|已经|现在|目前|这里|那里|完全|不相关|相关|有什么|区别|不同|主要|具体|详细|[的了吗呢啊吧呀哦嘛在和与对把被给让从到中里上下很就也都还又再才要会能])/g;
const LATIN_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'it',
  'this', 'that', 'these', 'those', 'and', 'or', 'not', 'do', 'does', 'did',
  'how', 'what', 'why', 'when', 'where', 'can', 'could', 'should', 'would',
  'please', 'help', 'me', 'check', 'about',
]);
const YAML_FRONTMATTER_LINE_REGEX = /^(?:id|title|type|status|created_at|updated_at|createdAt|updatedAt|derived_from|source|sources|tags|aliases|category|date|author|related_concepts|relatedConcepts)\s*:/i;
const DIFF_HUNK_LINE_REGEX = /^@@\s+-\d+(?:,\d+)?(?:\s+\+\d+(?:,\d+)?)?\s+@@.*$/;

function parsePositiveTimeoutMs(raw: string | number | undefined, fallback: number): number {
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  return Math.max(50, Math.round(num));
}

function parseScoreDiscount(raw: string | number | undefined): number {
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isFinite(num) || num <= 0 || num > 1) {
    return DEFAULT_QMD_SCORE_DISCOUNT;
  }
  return num;
}

function parseQmdSearchMode(raw: string | undefined): QmdSearchMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'hybrid' || normalized === 'deep' || normalized === 'lex') {
    return normalized;
  }
  return 'lex';
}

function parseCollectionsList(raw: readonly string[] | string | undefined): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked roots (e.g. macOS `/var` -> `/private/var`)
    // canonicalize consistently even when the target leaf file does not exist yet on disk.
    let current = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...tail.reverse());
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function isPathInsideProject(candidatePath: string, projectPath: string): boolean {
  const normalizedProject = safeRealpath(projectPath);
  const normalizedCandidate = safeRealpath(candidatePath);
  if (normalizedCandidate === normalizedProject) {
    return true;
  }
  const prefix = normalizedProject.endsWith(path.sep)
    ? normalizedProject
    : `${normalizedProject}${path.sep}`;
  return normalizedCandidate.startsWith(prefix);
}

function safeDecodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeRelPath(rawPath: string): string {
  return safeDecodeUriSegment(rawPath)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

function readFirstNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return '';
}

function extractQmdRawItems(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.results)) {
    return record.results;
  }
  if (Array.isArray(record.hits)) {
    return record.hits;
  }
  return null;
}

type ParsedQmdLocation = {
  collection: string;
  relPath: string;
  candidateFsPaths: string[];
};

function parseQmdLocation(item: Record<string, unknown>): ParsedQmdLocation | null {
  const rawUri = readFirstNonEmptyString(item, ['file', 'uri', 'path', 'docPath', 'filepath']);
  const explicitCollection = readFirstNonEmptyString(item, ['collection', 'collectionName']);
  const candidateFsPaths: string[] = [];

  for (const fsKey of ['absPath', 'absolutePath', 'fullPath', 'fsPath', 'sourcePath'] as const) {
    const value = item[fsKey];
    if (typeof value === 'string' && value.trim()) {
      candidateFsPaths.push(value.trim());
    }
  }

  let collection = explicitCollection || 'default';
  let relPath = '';

  if (rawUri.startsWith('qmd://')) {
    const withoutScheme = rawUri.slice('qmd://'.length).split(/[?#]/, 1)[0] ?? '';
    const slashIndex = withoutScheme.indexOf('/');
    if (slashIndex > 0) {
      collection = safeDecodeUriSegment(withoutScheme.slice(0, slashIndex)).trim() || collection;
      relPath = normalizeRelPath(withoutScheme.slice(slashIndex + 1));
    } else if (withoutScheme.trim()) {
      relPath = normalizeRelPath(withoutScheme);
    }
  } else if (rawUri.startsWith('file://')) {
    try {
      const localPath = fileURLToPath(rawUri);
      candidateFsPaths.push(localPath);
      relPath = normalizeRelPath(path.basename(localPath));
    } catch {
      relPath = normalizeRelPath(rawUri.slice('file://'.length));
    }
  } else if (rawUri) {
    if (path.isAbsolute(rawUri)) {
      candidateFsPaths.push(rawUri);
    }
    relPath = normalizeRelPath(rawUri);
  }

  const rootDir = readFirstNonEmptyString(item, ['collectionPath', 'rootPath']);
  if (rootDir && relPath) {
    candidateFsPaths.push(path.join(rootDir, relPath));
  }

  if (!relPath) {
    return null;
  }

  return {
    collection,
    relPath,
    candidateFsPaths,
  };
}

/**
 * Sanitizes user query text so `qmd` `POST /query` never rejects it with HTTP 500:
 * - collapses newlines/tabs into spaces (single-line requirement in `structuredSearch`),
 * - strips double quotes (prevents unmatched `"` validation failures in `validateLexQuery`),
 * - strips leading `-` flags on tokens (prevents negation syntax errors in `validateSemanticQuery`).
 */
export function sanitizeQmdQueryText(rawQuery: string): string {
  return rawQuery
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/"+/g, ' ')
    .replace(/(^|\s)-+(?=\S)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_QMD_QUERY_CHARS)
    .trim();
}

function extractSalientQueryTerms(cleanQuery: string): { latinTerms: string[]; cjkTerms: string[] } {
  const latinTerms: string[] = [];
  const latinSeen = new Set<string>();
  for (const match of cleanQuery.matchAll(/[A-Za-z0-9_][A-Za-z0-9_./:-]*/g)) {
    const raw = match[0].replace(/^[:./-]+|[:./-]+$/g, '');
    const lower = raw.toLowerCase();
    if (raw.length < 2 || LATIN_STOPWORDS.has(lower) || latinSeen.has(lower)) {
      continue;
    }
    latinSeen.add(lower);
    latinTerms.push(raw);
  }

  const cjkTerms: string[] = [];
  const cjkSeen = new Set<string>();
  const addCjkTerm = (term: string) => {
    const trimmed = term.trim();
    if (trimmed.length < 2 || cjkSeen.has(trimmed)) {
      return;
    }
    cjkSeen.add(trimmed);
    cjkTerms.push(trimmed);
  };

  for (const runMatch of cleanQuery.matchAll(/[\u3400-\u9FFF\uF900-\uFAFF]+/g)) {
    const fragments = runMatch[0]
      .replace(CJK_FILLER_SPLIT_REGEX, ' ')
      .split(/\s+/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2);
    for (const fragment of fragments) {
      if (fragment.length <= 4) {
        addCjkTerm(fragment);
      } else {
        // Split longer CJK compound phrases into 2-char core segments plus head/tail bigrams
        // because `qmd` FTS5 wraps each continuous CJK token as an exact phrase.
        addCjkTerm(fragment.slice(0, 4));
        for (let offset = 0; offset + 2 <= fragment.length; offset += 2) {
          addCjkTerm(fragment.slice(offset, offset + 2));
        }
        if (fragment.length % 2 === 1) {
          addCjkTerm(fragment.slice(-2));
        }
      }
    }
  }

  return { latinTerms, cjkTerms };
}

/**
 * Builds 1..4 protocol-safe `lex` sub-queries for `qmd` `POST /query`:
 * - concise keyword queries (<= 2 tokens, no long CJK sentence) stay intact as a single `lex` query;
 * - natural-language / multi-clause Chinese sentences are decomposed into focused `lex` sub-queries
 *   so `qmd`'s AND-joined FTS5 phrase matching still recalls relevant notes in pure `lex` mode.
 */
function buildQmdLexQueries(cleanQuery: string): string[] {
  const rawTokens = cleanQuery.split(/\s+/).filter(Boolean);
  const hasLongCjkRun = /[\u3400-\u9FFF\uF900-\uFAFF]{5,}/.test(cleanQuery);
  const { latinTerms, cjkTerms } = extractSalientQueryTerms(cleanQuery);

  if (rawTokens.length <= 2 && !hasLongCjkRun) {
    return [cleanQuery];
  }

  const subQueries: string[] = [];
  const seen = new Set<string>();
  const pushQuery = (candidate: string) => {
    const normalized = candidate.replace(/\s+/g, ' ').trim();
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key) || subQueries.length >= MAX_LEX_SUBQUERIES) {
      return;
    }
    seen.add(key);
    subQueries.push(normalized);
  };

  if (latinTerms.length > 0 && cjkTerms.length > 0) {
    pushQuery(`${latinTerms[0]} ${cjkTerms[0]}`);
  } else if (cjkTerms.length >= 2) {
    pushQuery(`${cjkTerms[0]} ${cjkTerms[1]}`);
  } else if (latinTerms.length >= 2) {
    pushQuery(`${latinTerms[0]} ${latinTerms[1]}`);
  }

  for (const term of cjkTerms) {
    pushQuery(term);
  }
  for (const term of latinTerms) {
    pushQuery(term);
  }

  if (subQueries.length === 0) {
    pushQuery(cleanQuery);
  }
  return subQueries;
}

function stripQmdSnippetDecorations(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const cleanedLines: string[] = [];
  let inLeadingFrontmatter = true;

  for (const rawLine of lines) {
    // Strip `qmd` `addLineNumbers()` prefix (e.g. `22: ## 定义`).
    const withoutLineNo = rawLine.replace(/^\s*\d+:\s?/, '');
    const trimmed = withoutLineNo.trim();
    if (!trimmed) {
      continue;
    }
    // Drop `qmd` unified-diff hunk header (e.g. `@@ -21,4 @@ (20 before, 36 after)`).
    if (DIFF_HUNK_LINE_REGEX.test(trimmed)) {
      continue;
    }
    // Drop YAML frontmatter delimiters and pure metadata key/value lines at the top of a snippet.
    if (trimmed === '---' || YAML_FRONTMATTER_LINE_REGEX.test(trimmed)) {
      continue;
    }
    if (inLeadingFrontmatter && /^-\s+["']?[^"'\s]+["']?$/.test(trimmed)) {
      continue;
    }
    inLeadingFrontmatter = false;
    cleanedLines.push(withoutLineNo);
  }

  return cleanedLines.join('\n');
}

function stripMarkdownForSnippet(raw: string): string {
  return markdownToPlainText(stripQmdSnippetDecorations(raw));
}

function markdownToPlainText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeQueryTextCoverage(cleanQuery: string, searchableText: string): {
  termCount: number;
  coverage: number;
} {
  const { latinTerms, cjkTerms } = extractSalientQueryTerms(cleanQuery);
  const allTerms = [...latinTerms, ...cjkTerms];
  if (allTerms.length === 0) {
    return { termCount: 0, coverage: 0 };
  }

  const haystack = searchableText.toLowerCase();
  let matched = 0;
  for (const term of allTerms) {
    const lowerTerm = term.toLowerCase();
    if (haystack.includes(lowerTerm)) {
      matched += 1;
      continue;
    }
    if (CJK_CHAR_REGEX.test(term) && term.length > 2) {
      let bigramMatched = false;
      for (let i = 0; i + 2 <= term.length; i += 1) {
        if (haystack.includes(term.slice(i, i + 2).toLowerCase())) {
          bigramMatched = true;
          break;
        }
      }
      if (bigramMatched) {
        matched += 0.7;
      }
    }
  }

  return {
    termCount: allTerms.length,
    coverage: Math.min(1, matched / allTerms.length),
  };
}

/**
 * Calibrates `qmd` scores against `rerank: false` rank-reciprocal (`1 / rank`) inflation:
 * - `deep` (`rerank: true`) trusts `qmd`'s cross-encoder relevance score directly (still capping
 *   degenerate single-char queries <= 0.35).
 * - `lex` (`rerank: false`) scales by lexical term coverage (`0.35..1.0`).
 * - `hybrid` (`rerank: false`) keeps corroborated `lex + vec` hits above `0.50` (`0.62..1.0`),
 *   while capping zero-overlap vec-only KNN hits at `<= 0.45` so unrelated chitchat never spams
 *   `mode=recall` (>= 0.50) yet genuine cross-vocabulary semantic hits stay visible to explicit
 *   `bot_memory_recall`.
 */
function calibrateQmdHitScore(
  searchMode: QmdSearchMode,
  rawScore: number,
  scoreDiscount: number,
  cleanQuery: string,
  searchableText: string,
): number {
  const base = Math.min(MAX_QMD_DISCOUNTED_SCORE, Math.max(0, Math.min(1, rawScore)) * scoreDiscount);
  const { termCount, coverage } = computeQueryTextCoverage(cleanQuery, searchableText);
  if (termCount === 0) {
    return Number(Math.min(base, 0.35).toFixed(4));
  }

  if (searchMode === 'deep') {
    return Number(base.toFixed(4));
  }

  if (searchMode === 'hybrid') {
    if (coverage <= 0) {
      return Number(Math.min(0.45, base * 0.5).toFixed(4));
    }
    const factor = 0.62 + 0.38 * coverage;
    return Number(Math.min(MAX_QMD_DISCOUNTED_SCORE, base * factor).toFixed(4));
  }

  if (coverage <= 0) {
    return Number((base * 0.35).toFixed(4));
  }
  const factor = 0.35 + 0.65 * coverage;
  return Number(Math.min(MAX_QMD_DISCOUNTED_SCORE, base * factor).toFixed(4));
}

function truncateContent(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractFrontmatterFallbackClue(
  rawSnippet: string,
  item: Record<string, unknown>,
): string {
  const parts: string[] = [];
  const meta = (
    item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
      ? (item.metadata as Record<string, unknown>)
      : item.frontmatter && typeof item.frontmatter === 'object' && !Array.isArray(item.frontmatter)
        ? (item.frontmatter as Record<string, unknown>)
        : null
  );

  const summaryText = meta
    ? readFirstNonEmptyString(meta, ['summary', 'description'])
    : '';
  if (summaryText) {
    parts.push(summaryText);
  }

  let typeLabel = meta ? readFirstNonEmptyString(meta, ['type']) : '';
  const tags: string[] = [];
  if (meta && Array.isArray(meta.tags)) {
    for (const tag of meta.tags) {
      if (typeof tag === 'string' && tag.trim()) {
        tags.push(tag.trim());
      }
    }
  }

  for (const rawLine of rawSnippet.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*\d+:\s?/, '').trim();
    if (!typeLabel) {
      const typeMatch = /^type\s*:\s*["']?([^"'\n]+?)["']?\s*$/i.exec(line);
      if (typeMatch?.[1]) {
        typeLabel = typeMatch[1].trim();
      }
    }
    if (tags.length === 0) {
      const inlineTags = /^tags\s*:\s*\[([^\]]+)\]/i.exec(line);
      if (inlineTags?.[1]) {
        for (const piece of inlineTags[1].split(',')) {
          const cleaned = piece.replace(/["']/g, '').trim();
          if (cleaned) {
            tags.push(cleaned);
          }
        }
      }
    }
  }

  const metaBits: string[] = [];
  if (typeLabel) {
    metaBits.push(typeLabel);
  }
  if (tags.length > 0) {
    metaBits.push(`tags: ${tags.slice(0, 5).join(', ')}`);
  }
  if (metaBits.length > 0) {
    parts.push(`(${metaBits.join(' · ')})`);
  }

  return parts.join(' ').trim();
}

function formatQmdContent(
  title: string,
  rawSnippet: string,
  item?: Record<string, unknown>,
  fallbackLeadBody?: string,
): string {
  const cleanTitle = stripMarkdownForSnippet(title);
  const cleanBody = stripMarkdownForSnippet(rawSnippet) || (fallbackLeadBody?.trim() ?? '');
  if (!cleanTitle && !cleanBody) {
    return '';
  }
  let combined: string;
  if (!cleanTitle) {
    combined = cleanBody;
  } else if (!cleanBody) {
    const fallbackClue = item ? extractFrontmatterFallbackClue(rawSnippet, item) : '';
    combined = fallbackClue ? `[${cleanTitle}] ${fallbackClue}` : `[${cleanTitle}]`;
  } else if (
    cleanBody.startsWith(`[${cleanTitle}]`)
    || cleanBody.toLowerCase().startsWith(cleanTitle.toLowerCase())
  ) {
    combined = cleanBody;
  } else {
    combined = `[${cleanTitle}] ${cleanBody}`;
  }
  return truncateContent(combined, MAX_QMD_CONTENT_CHARS);
}

type StrictQmdUri = {
  collection: string;
  relPath: string;
  canonicalUri: string;
};

const FORBIDDEN_URI_CHAR_REGEX = /[\x00-\x1F\x7F\\?#]/;

function strictDecodeUriSegment(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 3; pass += 1) {
    if (!current.includes('%')) {
      return current;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      throw new AppError('Malformed percent-encoding in qmd:// URI.', {
        code: 'INVALID_QMD_URI',
        statusCode: 400,
      });
    }
    if (decoded === current) {
      break;
    }
    current = decoded;
  }
  if (current.includes('%')) {
    throw new AppError('Excessive percent-encoding in qmd:// URI.', {
      code: 'INVALID_QMD_URI',
      statusCode: 400,
    });
  }
  return current;
}

function parseStrictQmdDocumentUri(
  rawUri: string,
  allowedCollections: readonly string[],
): StrictQmdUri {
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('qmd://')) {
    throw new AppError('Only qmd://<collection>/<path> URIs are supported.', {
      code: 'INVALID_QMD_URI',
      statusCode: 400,
    });
  }
  // Reject control chars, query/hash fragments, and backslashes before decoding.
  if (FORBIDDEN_URI_CHAR_REGEX.test(trimmed)) {
    throw new AppError('Invalid characters in qmd:// URI.', {
      code: 'INVALID_QMD_URI',
      statusCode: 400,
    });
  }
  const withoutScheme = trimmed.slice('qmd://'.length);
  const slashIndex = withoutScheme.indexOf('/');
  if (slashIndex <= 0) {
    throw new AppError('qmd:// URI must include both collection and document path.', {
      code: 'INVALID_QMD_URI',
      statusCode: 400,
    });
  }
  const collection = strictDecodeUriSegment(withoutScheme.slice(0, slashIndex)).trim();
  const rawRelPath = withoutScheme.slice(slashIndex + 1);
  if (
    !collection
    || !rawRelPath
    || collection === '.'
    || collection === '..'
    || collection.includes('/')
    || FORBIDDEN_URI_CHAR_REGEX.test(collection)
  ) {
    throw new AppError('Invalid collection in qmd:// URI.', {
      code: 'INVALID_QMD_URI',
      statusCode: 400,
    });
  }

  const rawSegments = rawRelPath.split('/');
  const cleanSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    const decoded = strictDecodeUriSegment(rawSeg).trim();
    if (
      !decoded
      || decoded === '.'
      || decoded === '..'
      || decoded.includes('/')
      || FORBIDDEN_URI_CHAR_REGEX.test(decoded)
    ) {
      throw new AppError('Path traversal or invalid segment is not allowed in qmd:// URI.', {
        code: 'INVALID_QMD_URI',
        statusCode: 400,
      });
    }
    cleanSegments.push(decoded);
  }
  if (cleanSegments.length === 0) {
    throw new AppError('Document path is required in qmd:// URI.', {
      code: 'INVALID_QMD_URI',
      statusCode: 400,
    });
  }

  if (allowedCollections.length > 0 && !allowedCollections.includes(collection)) {
    throw new AppError(`Collection "${collection}" is not in the configured QMD allowlist.`, {
      code: 'QMD_COLLECTION_FORBIDDEN',
      statusCode: 403,
    });
  }

  const relPath = cleanSegments.join('/');
  return {
    collection,
    relPath,
    canonicalUri: `qmd://${collection}/${relPath}`,
  };
}

function stripLeadingQmdContextComment(rawText: string): string {
  return rawText.replace(/^<!--\s*Context:[\s\S]*?-->\s*(?:\r?\n)*/i, '');
}

function extractLeadBodyFromMarkdown(rawMarkdown: string, title: string): string {
  const withoutContext = stripLeadingQmdContextComment(rawMarkdown).replace(/^\uFEFF/, '');
  // Strip a full leading YAML frontmatter block (`---\n...\n---` or empty `---\n---`) when present.
  let body = withoutContext;
  const fmMatch = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/.exec(body);
  if (fmMatch) {
    body = body.slice(fmMatch[0].length);
  } else if (body.startsWith('---\n') || body.startsWith('---\r\n')) {
    // Frontmatter ran past the fetched line window; nothing usable in this slice.
    return '';
  }

  const lines = body.split(/\r?\n/);
  const cleanTitleLower = stripMarkdownForSnippet(title).toLowerCase();
  const kept: string[] = [];
  let skippedMatchingH1 = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (!skippedMatchingH1 && /^#\s+/.test(trimmed)) {
      const headingText = trimmed.replace(/^#\s+/, '').trim().toLowerCase();
      if (cleanTitleLower && headingText === cleanTitleLower) {
        skippedMatchingH1 = true;
        continue;
      }
    }
    kept.push(line);
  }

  return markdownToPlainText(kept.join('\n'));
}

function parseQmdMcpJsonRpcEnvelope(rawText: string, contentType: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return null;
  }
  if (!contentType.includes('text/event-stream') && trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  // Streamable HTTP SSE format: scan `data:` lines for the JSON-RPC response frame.
  let lastObject: Record<string, unknown> | null = null;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) {
      continue;
    }
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') {
      continue;
    }
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if ('result' in record || 'error' in record) {
          return record;
        }
        lastObject = record;
      }
    } catch {
      // Ignore malformed SSE comment/chunk lines.
    }
  }
  return lastObject;
}

type QmdMcpFetchedDoc = {
  title?: string;
  text: string;
};

function extractQmdMcpGetPayload(envelope: Record<string, unknown>): QmdMcpFetchedDoc | null {
  const result = envelope.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return null;
  }
  const resultRecord = result as Record<string, unknown>;
  if (resultRecord.isError === true) {
    return null;
  }
  const content = resultRecord.content;
  if (!Array.isArray(content)) {
    return null;
  }
  for (const entry of content) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const item = entry as Record<string, unknown>;
    if (item.type === 'resource' && item.resource && typeof item.resource === 'object' && !Array.isArray(item.resource)) {
      const resource = item.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') {
        const title = typeof resource.title === 'string' && resource.title.trim()
          ? resource.title.trim()
          : undefined;
        return {
          ...(title ? { title } : {}),
          text: stripLeadingQmdContextComment(resource.text),
        };
      }
    }
    if (item.type === 'text' && typeof item.text === 'string') {
      return {
        text: stripLeadingQmdContextComment(item.text),
      };
    }
  }
  return null;
}

function deriveCategory(item: Record<string, unknown>, collection: string): BotMemoryCategory {
  const direct = item.category;
  if (typeof direct === 'string' && VALID_CATEGORIES.has(direct as BotMemoryCategory)) {
    return direct as BotMemoryCategory;
  }
  for (const metaKey of ['metadata', 'frontmatter'] as const) {
    const meta = item[metaKey];
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const metaRecord = meta as Record<string, unknown>;
      const metaCategory = metaRecord.category;
      if (typeof metaCategory === 'string' && VALID_CATEGORIES.has(metaCategory as BotMemoryCategory)) {
        return metaCategory as BotMemoryCategory;
      }
      const metaType = typeof metaRecord.type === 'string' ? metaRecord.type.trim().toLowerCase() : '';
      if (metaType === 'decision' || metaType === 'adr' || metaType === 'spec') {
        return 'decision';
      }
      if (metaType === 'preference' || metaType === 'convention') {
        return 'preference';
      }
      if (metaType === 'observation') {
        return 'observation';
      }
    }
  }
  const normalizedCollection = collection.toLowerCase();
  if (/(?:spec|specs|decision|decisions|adr|arch)/.test(normalizedCollection)) {
    return 'decision';
  }
  if (/(?:pref|preference|style|convention)/.test(normalizedCollection)) {
    return 'preference';
  }
  return 'experience';
}

function extractRawScore(item: Record<string, unknown>): number {
  for (const key of ['score', 'similarity', 'rankScore'] as const) {
    const value = item[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return 0.5;
}

function extractRecordedAtMs(item: Record<string, unknown>, fallbackNowMs: number): number {
  for (const key of ['mtimeMs', 'updatedAtMs', 'recordedAtMs'] as const) {
    const value = item[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.round(value);
    }
  }
  for (const key of ['modifiedAt', 'updatedAt', 'mtime'] as const) {
    const value = item[key];
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return fallbackNowMs;
}

function deriveStableQmdRecordId(
  collection: string,
  relPath: string,
  headingSeed: string,
): string {
  const hash8 = createHash('sha256')
    .update(`${relPath}\u0000${headingSeed}`)
    .digest('hex')
    .slice(0, 8);
  return `qmd:${collection}:${relPath}#${hash8}`;
}

/**
 * Resolves the external QMD / sub-timeout recall budget from `CLOUDCLI_BOT_QMD_TIMEOUT_MS`,
 * defaulting to `600ms` so slow external lookups never exhaust the `1200ms` auto-recall cap.
 * Consumed by `bot-memory-manager.service.ts` and `qmd-external-memory.provider.ts`.
 */
export function resolveEnvQmdTimeoutMs(): number {
  return Math.min(MAX_RECALL_TIMEOUT_MS, parsePositiveTimeoutMs(process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS, DEFAULT_QMD_TIMEOUT_MS));
}

/**
 * Creates a strictly read-only `BotExternalMemoryProvider` talking to a local `qmd` HTTP daemon's
 * `POST /query` (search) and stateless `POST /mcp` (`get`, document read / lead-body backfill)
 * endpoints. Never exposes `retain` or `invalidate`.
 * Consumed by `bot-memory-manager.service.ts`, `markdown-hybrid-index.service.ts`, and tests.
 */
export function createQmdExternalMemoryProvider(
  config: QmdExternalMemoryProviderConfig,
): BotExternalMemoryProvider {
  const id = config.id?.trim() || 'qmd';
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '');
  const collections = parseCollectionsList(config.collections);
  const searchMode: QmdSearchMode = config.searchMode ?? 'lex';
  const configuredTimeoutMs = parsePositiveTimeoutMs(config.timeoutMs, DEFAULT_QMD_TIMEOUT_MS);
  const timeoutMs = Math.min(MAX_RECALL_TIMEOUT_MS, configuredTimeoutMs);
  const scoreDiscount = parseScoreDiscount(config.scoreDiscount);
  const apiKey = config.apiKey?.trim() || '';
  const fetchImpl = config.fetchImpl ?? fetch;
  const throwOnError = Boolean(config.throwOnError);
  let lastWarningAtMs = 0;
  let mcpRequestId = 0;
  const leadBodyCache = new Map<string, { body: string; expiresAtMs: number }>();

  const warnThrottled = (message: string, details: Record<string, unknown>): void => {
    const now = Date.now();
    if (now - lastWarningAtMs < WARNING_THROTTLE_MS) {
      return;
    }
    lastWarningAtMs = now;
    console.warn(`[QmdExternalMemoryProvider] ${message}`, details);
  };

  const fetchQmdMcpGet = async (
    fileUri: string,
    fromLine: number,
    maxLines: number,
    signal: AbortSignal,
  ): Promise<QmdMcpFetchedDoc | null> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    mcpRequestId += 1;
    const response = await fetchImpl(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: mcpRequestId,
        method: 'tools/call',
        params: {
          name: 'get',
          arguments: {
            file: fileUri,
            fromLine,
            maxLines,
            lineNumbers: false,
          },
        },
      }),
      signal,
    });
    if (!response.ok) {
      return null;
    }
    const contentType = response.headers.get('content-type') ?? '';
    const rawBody = await response.text();
    const envelope = parseQmdMcpJsonRpcEnvelope(rawBody, contentType);
    if (!envelope) {
      return null;
    }
    return extractQmdMcpGetPayload(envelope);
  };

  const fetchLeadBodyWithCache = async (
    uri: string,
    title: string,
    signal: AbortSignal,
  ): Promise<string> => {
    const now = Date.now();
    const cached = leadBodyCache.get(uri);
    if (cached && cached.expiresAtMs > now) {
      return cached.body;
    }
    if (signal.aborted) {
      return '';
    }
    try {
      const doc = await fetchQmdMcpGet(uri, 1, LEAD_BODY_FETCH_MAX_LINES, signal);
      if (!doc?.text) {
        return '';
      }
      const leadBody = extractLeadBodyFromMarkdown(doc.text, title);
      if (leadBodyCache.size >= LEAD_BODY_CACHE_MAX_ENTRIES) {
        const oldestKey = leadBodyCache.keys().next().value;
        if (oldestKey !== undefined) {
          leadBodyCache.delete(oldestKey);
        }
      }
      leadBodyCache.set(uri, { body: leadBody, expiresAtMs: now + LEAD_BODY_CACHE_TTL_MS });
      return leadBody;
    } catch (error) {
      if (!signal.aborted) {
        warnThrottled('QMD lead-body lookup failed; keeping the original snippet.', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return '';
    }
  };

  return {
    id,
    recallTimeoutMs: timeoutMs,
    async recall(input, signal): Promise<BotMemoryRecallHit[]> {
      const cleanQuery = sanitizeQmdQueryText(input.query);
      if (!cleanQuery || input.limit <= 0) {
        return [];
      }
      if (input.tiers && input.tiers.length > 0 && !input.tiers.includes('semantic')) {
        return [];
      }
      if (signal?.aborted) {
        return [];
      }

      const lexQueries = buildQmdLexQueries(cleanQuery);
      const searches: Array<{ type: 'lex' | 'vec'; query: string }> = searchMode === 'lex'
        ? lexQueries.map((q) => ({ type: 'lex', query: q }))
        : [
            ...lexQueries.map((q) => ({ type: 'lex' as const, query: q })),
            { type: 'vec', query: cleanQuery },
          ];

      const requestBody: Record<string, unknown> = {
        searches,
        limit: Math.max(1, Math.min(50, Math.floor(input.limit))),
        rerank: searchMode === 'deep',
        ...(collections.length > 0 ? { collections } : {}),
      };

      const deadline = AbortSignal.timeout(timeoutMs);
      const querySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      // Stop optional reads early so a slow document cannot discard the query results.
      const backfillDeadline = AbortSignal.timeout(Math.floor(timeoutMs * 0.8));
      try {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json',
        };
        if (apiKey) {
          headers.authorization = `Bearer ${apiKey}`;
        }
        const response = await fetchImpl(`${baseUrl}/query`, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal: querySignal,
        });
        if (!response.ok) {
          if (throwOnError) {
            throw new Error(`QMD /query returned HTTP ${response.status}`);
          }
          warnThrottled('QMD /query returned non-OK HTTP status; degrading to empty hits.', {
            status: response.status,
            baseUrl,
          });
          return [];
        }

        const payload: unknown = await response.json();
        const rawItems = extractQmdRawItems(payload);
        if (!rawItems) {
          if (throwOnError) {
            throw new Error('QMD /query returned an unrecognized response payload.');
          }
          warnThrottled('QMD /query returned an unrecognized payload shape; degrading to empty hits.', {
            baseUrl,
          });
          return [];
        }

        const allowedCategories = input.categories && input.categories.length > 0
          ? new Set(input.categories)
          : null;

        type PreparedCandidate = {
          item: Record<string, unknown>;
          location: ParsedQmdLocation;
          uri: string;
          category: BotMemoryCategory;
          title: string;
          rawSnippet: string;
          cleanSnippetBody: string;
          rawScore: number;
        };

        const candidates: PreparedCandidate[] = [];
        for (const rawEntry of rawItems) {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            continue;
          }
          const item = rawEntry as Record<string, unknown>;
          const location = parseQmdLocation(item);
          if (!location || (collections.length > 0 && !collections.includes(location.collection))) {
            continue;
          }

          if (
            input.projectPath
            && location.candidateFsPaths.some((candidate) => isPathInsideProject(candidate, input.projectPath!))
          ) {
            continue;
          }

          const category = deriveCategory(item, location.collection);
          if (allowedCategories && !allowedCategories.has(category)) {
            continue;
          }

          const title = readFirstNonEmptyString(item, ['title', 'heading', 'section', 'headingPath']);
          const rawSnippet = readFirstNonEmptyString(item, ['snippet', 'content', 'body', 'text']);
          const cleanSnippetBody = stripMarkdownForSnippet(rawSnippet);
          const rawScore = Math.max(0, Math.min(1, extractRawScore(item)));
          const uri = `qmd://${location.collection}/${location.relPath}`;

          candidates.push({
            item,
            location,
            uri,
            category,
            title,
            rawSnippet,
            cleanSnippetBody,
            rawScore,
          });
        }

        // When `qmd` slices a hit inside YAML frontmatter, `cleanSnippetBody` is empty.
        // Backfill the lead body for the top few such hits within the same timeout budget
        // so both recall output and coverage-based score calibration see real prose.
        const leadBodyByUri = new Map<string, string>();
        const emptyBodyTargets = candidates
          .filter((candidate) => !candidate.cleanSnippetBody)
          .sort((a, b) => b.rawScore - a.rawScore);
        const uniqueTargets: Array<{ uri: string; title: string }> = [];
        const seenTargetUris = new Set<string>();
        for (const target of emptyBodyTargets) {
          if (seenTargetUris.has(target.uri)) {
            continue;
          }
          seenTargetUris.add(target.uri);
          uniqueTargets.push({ uri: target.uri, title: target.title });
          if (uniqueTargets.length >= LEAD_BODY_FETCH_LIMIT) {
            break;
          }
        }
        if (uniqueTargets.length > 0 && !querySignal.aborted && !backfillDeadline.aborted) {
          const backfillSignal = AbortSignal.any([querySignal, backfillDeadline]);
          const fetchedBodies = await Promise.all(
            uniqueTargets.map(async (target) => ({
              uri: target.uri,
              body: await fetchLeadBodyWithCache(target.uri, target.title, backfillSignal),
            })),
          );
          for (const entry of fetchedBodies) {
            if (entry.body) {
              leadBodyByUri.set(entry.uri, entry.body);
            }
          }
        }

        const byRecordId = new Map<string, BotMemoryRecallHit>();
        for (const candidate of candidates) {
          const fallbackLeadBody = !candidate.cleanSnippetBody
            ? leadBodyByUri.get(candidate.uri)
            : undefined;
          const content = formatQmdContent(
            candidate.title,
            candidate.rawSnippet,
            candidate.item,
            fallbackLeadBody,
          );
          if (!content) {
            continue;
          }

          const headingSeed = (
            readFirstNonEmptyString(candidate.item, ['headingPath', 'section', 'heading', 'title']).toLowerCase()
            || String(candidate.item.chunkIndex ?? candidate.item.lineStart ?? candidate.item.line ?? 'root')
          );
          const recordId = deriveStableQmdRecordId(
            candidate.location.collection,
            candidate.location.relPath,
            headingSeed,
          );
          const calibratedScore = calibrateQmdHitScore(
            searchMode,
            candidate.rawScore,
            scoreDiscount,
            cleanQuery,
            `${candidate.title} ${fallbackLeadBody ?? ''} ${content} ${candidate.location.relPath}`,
          );

          const hit: BotMemoryRecallHit = {
            recordId,
            tier: 'semantic',
            category: candidate.category,
            content,
            importance: 3,
            score: calibratedScore,
            evidenceNote: candidate.uri,
            recordedAtMs: extractRecordedAtMs(candidate.item, input.nowMs),
          };

          const existing = byRecordId.get(recordId);
          if (!existing || hit.score > existing.score) {
            byRecordId.set(recordId, hit);
          }
        }

        return Array.from(byRecordId.values())
          .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
          .slice(0, input.limit);
      } catch (error) {
        if (throwOnError) {
          throw error;
        }
        if (!signal?.aborted) {
          warnThrottled('QMD /query failed; degrading to local-only recall.', {
            baseUrl,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return [];
      }
    },

    async readDocument(input, signal): Promise<BotExternalDocumentReadResult | null> {
      const parsed = parseStrictQmdDocumentUri(input.uri, collections);
      const fromLine = typeof input.fromLine === 'number' && Number.isFinite(input.fromLine) && input.fromLine >= 1
        ? Math.floor(input.fromLine)
        : 1;
      const maxLines = typeof input.maxLines === 'number' && Number.isFinite(input.maxLines) && input.maxLines >= 1
        ? Math.min(MAX_READ_LINES, Math.floor(input.maxLines))
        : DEFAULT_READ_MAX_LINES;
      const maxChars = typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars >= 200
        ? Math.min(MAX_READ_CHARS, Math.floor(input.maxChars))
        : DEFAULT_READ_MAX_CHARS;

      if (signal?.aborted) {
        return null;
      }

      const readTimeoutMs = Math.max(configuredTimeoutMs, MIN_READ_TIMEOUT_MS);
      const deadline = AbortSignal.timeout(readTimeoutMs);
      const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        // Request one extra line so `truncated` accurately reflects whether more lines exist.
        const doc = await fetchQmdMcpGet(parsed.canonicalUri, fromLine, maxLines + 1, readSignal);
        if (!doc) {
          return null;
        }
        const rawLines = doc.text.split(/\r?\n/);
        let truncated = rawLines.length > maxLines;
        const lineCandidates = truncated ? rawLines.slice(0, maxLines) : rawLines;
        const keptLines: string[] = [];
        let charCount = 0;
        for (const line of lineCandidates) {
          const nextLength = keptLines.length === 0 ? line.length : charCount + 1 + line.length;
          if (nextLength > maxChars) {
            truncated = true;
            if (keptLines.length === 0) {
              keptLines.push(`${line.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`);
            }
            break;
          }
          keptLines.push(line);
          charCount = nextLength;
        }
        return {
          uri: parsed.canonicalUri,
          ...(doc.title ? { title: doc.title } : {}),
          content: keptLines.join('\n'),
          fromLine,
          returnedLines: keptLines.length,
          truncated,
        };
      } catch (error) {
        if (!signal?.aborted) {
          warnThrottled('QMD /mcp get failed while reading external document.', {
            baseUrl,
            uri: parsed.canonicalUri,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return null;
      }
    },

    close(): void {
      leadBodyCache.clear();
    },
  };
}

/**
 * Parsed environment configuration for the read-only QMD external knowledge base.
 * Single source of truth shared between provider construction and status reporting.
 * Consumed by `bot-memory-manager.service.ts` and `qmd-external-memory.provider.ts`.
 */
export function readEnvQmdExternalMemoryConfig(): {
  baseUrl: string | null;
  collections: string[];
  searchMode: QmdSearchMode;
  timeoutMs: number;
  scoreDiscount: number;
  hasApiKey: boolean;
} {
  const baseUrl = process.env.CLOUDCLI_BOT_QMD_URL?.trim() || null;
  const collections = parseCollectionsList(process.env.CLOUDCLI_BOT_QMD_COLLECTIONS);
  const searchMode = parseQmdSearchMode(process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE);
  const timeoutMs = resolveEnvQmdTimeoutMs();
  const scoreDiscount = parseScoreDiscount(process.env.CLOUDCLI_BOT_QMD_SCORE_DISCOUNT);
  const hasApiKey = Boolean(process.env.CLOUDCLI_BOT_QMD_API_KEY?.trim());
  return {
    baseUrl,
    collections,
    searchMode,
    timeoutMs,
    scoreDiscount,
    hasApiKey,
  };
}

/**
 * Instantiates a read-only `QmdExternalMemoryProvider` from `CLOUDCLI_BOT_QMD_*` env vars,
 * returning `null` when `CLOUDCLI_BOT_QMD_URL` is unset.
 * Consumed by `bot-memory-manager.service.ts` and tests.
 */
export function createEnvQmdExternalMemoryProvider(
  options: { throwOnError?: boolean } = {},
): BotExternalMemoryProvider | null {
  const envCfg = readEnvQmdExternalMemoryConfig();
  if (!envCfg.baseUrl) {
    return null;
  }
  const apiKey = process.env.CLOUDCLI_BOT_QMD_API_KEY?.trim();

  return createQmdExternalMemoryProvider({
    baseUrl: envCfg.baseUrl,
    ...(envCfg.collections.length > 0 ? { collections: envCfg.collections } : {}),
    searchMode: envCfg.searchMode,
    timeoutMs: envCfg.timeoutMs,
    scoreDiscount: envCfg.scoreDiscount,
    ...(apiKey ? { apiKey } : {}),
    ...(options.throwOnError ? { throwOnError: true } : {}),
  });
}
