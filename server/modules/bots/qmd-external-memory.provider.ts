/**
 * Read-only external memory adapter for a local `tobi/qmd` HTTP daemon
 * (`qmd mcp --http --daemon`, default loopback port `8181`).
 *
 * - Implements `BotExternalMemoryProvider` with `recall()` ONLY (no `retain` / `invalidate`),
 *   so `BotMemoryManager` never fires redundant write requests or warning noise against QMD.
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

import type {
  BotExternalMemoryProvider,
  BotMemoryCategory,
  BotMemoryRecallHit,
} from '@/shared/types.js';

/** Search tier forwarded to `qmd` `POST /query`. Consumed by `qmd-external-memory.provider.ts` and tests. */
export type QmdSearchMode = 'lex' | 'hybrid' | 'deep';

/** Configuration for `createQmdExternalMemoryProvider`. */
export type QmdExternalMemoryProviderConfig = {
  id?: string;
  baseUrl: string;
  collections?: string[];
  searchMode?: QmdSearchMode;
  timeoutMs?: number;
  scoreDiscount?: number;
  apiKey?: string;
  fetchImpl?: typeof fetch;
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
const VALID_CATEGORIES = new Set<BotMemoryCategory>([
  'observation',
  'experience',
  'decision',
  'preference',
]);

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

function normalizeRelPath(rawPath: string): string {
  return rawPath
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
      collection = withoutScheme.slice(0, slashIndex).trim() || collection;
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

function stripMarkdownForSnippet(raw: string): string {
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

function truncateContent(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatQmdContent(title: string, rawSnippet: string): string {
  const cleanTitle = stripMarkdownForSnippet(title);
  const cleanBody = stripMarkdownForSnippet(rawSnippet);
  if (!cleanTitle && !cleanBody) {
    return '';
  }
  let combined: string;
  if (!cleanTitle) {
    combined = cleanBody;
  } else if (!cleanBody) {
    combined = `[${cleanTitle}]`;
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

function deriveCategory(item: Record<string, unknown>, collection: string): BotMemoryCategory {
  const direct = item.category;
  if (typeof direct === 'string' && VALID_CATEGORIES.has(direct as BotMemoryCategory)) {
    return direct as BotMemoryCategory;
  }
  if (item.frontmatter && typeof item.frontmatter === 'object' && !Array.isArray(item.frontmatter)) {
    const fmCategory = (item.frontmatter as Record<string, unknown>).category;
    if (typeof fmCategory === 'string' && VALID_CATEGORIES.has(fmCategory as BotMemoryCategory)) {
      return fmCategory as BotMemoryCategory;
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
  return parsePositiveTimeoutMs(process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS, DEFAULT_QMD_TIMEOUT_MS);
}

/**
 * Creates a strictly read-only `BotExternalMemoryProvider` talking to a local `qmd` HTTP daemon's
 * `POST /query` endpoint. Never exposes `retain` or `invalidate`.
 * Consumed by `bot-memory-manager.service.ts`, `markdown-hybrid-index.service.ts`, and tests.
 */
export function createQmdExternalMemoryProvider(
  config: QmdExternalMemoryProviderConfig,
): BotExternalMemoryProvider {
  const id = config.id?.trim() || 'qmd';
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '');
  const collections = parseCollectionsList(config.collections);
  const searchMode: QmdSearchMode = config.searchMode ?? 'lex';
  const timeoutMs = parsePositiveTimeoutMs(config.timeoutMs, DEFAULT_QMD_TIMEOUT_MS);
  const scoreDiscount = parseScoreDiscount(config.scoreDiscount);
  const apiKey = config.apiKey?.trim() || '';
  const fetchImpl = config.fetchImpl ?? fetch;
  let lastWarningAtMs = 0;

  const warnThrottled = (message: string, details: Record<string, unknown>): void => {
    const now = Date.now();
    if (now - lastWarningAtMs < WARNING_THROTTLE_MS) {
      return;
    }
    lastWarningAtMs = now;
    console.warn(`[QmdExternalMemoryProvider] ${message}`, details);
  };

  return {
    id,
    async recall(input, signal): Promise<BotMemoryRecallHit[]> {
      const query = input.query.trim();
      if (!query || input.limit <= 0) {
        return [];
      }
      if (input.tiers && input.tiers.length > 0 && !input.tiers.includes('semantic')) {
        return [];
      }
      if (signal?.aborted) {
        return [];
      }

      const searches: Array<{ type: 'lex' | 'vec'; query: string }> = searchMode === 'lex'
        ? [{ type: 'lex', query }]
        : [
            { type: 'lex', query },
            { type: 'vec', query },
          ];

      const requestBody: Record<string, unknown> = {
        searches,
        limit: Math.max(1, Math.min(50, Math.floor(input.limit))),
        rerank: searchMode === 'deep',
        ...(collections.length > 0 ? { collections } : {}),
      };

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`QMD query timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      const onExternalAbort = () => controller.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          controller.abort(signal.reason);
        } else {
          signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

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
          signal: controller.signal,
        });
        if (!response.ok) {
          warnThrottled('QMD /query returned non-OK HTTP status; degrading to empty hits.', {
            status: response.status,
            baseUrl,
          });
          return [];
        }

        const payload: unknown = await response.json();
        const rawItems = extractQmdRawItems(payload);
        if (!rawItems) {
          warnThrottled('QMD /query returned an unrecognized payload shape; degrading to empty hits.', {
            baseUrl,
          });
          return [];
        }

        const allowedCategories = input.categories && input.categories.length > 0
          ? new Set(input.categories)
          : null;
        const byRecordId = new Map<string, BotMemoryRecallHit>();

        for (const rawEntry of rawItems) {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            continue;
          }
          const item = rawEntry as Record<string, unknown>;
          const location = parseQmdLocation(item);
          if (!location) {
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
          const content = formatQmdContent(title, rawSnippet);
          if (!content) {
            continue;
          }

          const headingSeed = (
            readFirstNonEmptyString(item, ['headingPath', 'section', 'heading', 'title']).toLowerCase()
            || String(item.chunkIndex ?? item.lineStart ?? 'root')
          );
          const recordId = deriveStableQmdRecordId(location.collection, location.relPath, headingSeed);
          const clampedRawScore = Math.max(0, Math.min(1, extractRawScore(item)));
          const calibratedScore = Number(
            Math.min(MAX_QMD_DISCOUNTED_SCORE, clampedRawScore * scoreDiscount).toFixed(4),
          );

          const hit: BotMemoryRecallHit = {
            recordId,
            tier: 'semantic',
            category,
            content,
            importance: 3,
            score: calibratedScore,
            evidenceNote: `qmd://${location.collection}/${location.relPath}`,
            recordedAtMs: extractRecordedAtMs(item, input.nowMs),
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
        if (!signal?.aborted) {
          warnThrottled('QMD /query failed; degrading to local-only recall.', {
            baseUrl,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return [];
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Instantiates a read-only `QmdExternalMemoryProvider` from `CLOUDCLI_BOT_QMD_*` env vars,
 * returning `null` when `CLOUDCLI_BOT_QMD_URL` is unset.
 * Consumed by `bot-memory-manager.service.ts` and tests.
 */
export function createEnvQmdExternalMemoryProvider(): BotExternalMemoryProvider | null {
  const baseUrl = process.env.CLOUDCLI_BOT_QMD_URL?.trim();
  if (!baseUrl) {
    return null;
  }
  const collections = parseCollectionsList(process.env.CLOUDCLI_BOT_QMD_COLLECTIONS);
  const searchMode = parseQmdSearchMode(process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE);
  const timeoutMs = resolveEnvQmdTimeoutMs();
  const scoreDiscount = parseScoreDiscount(process.env.CLOUDCLI_BOT_QMD_SCORE_DISCOUNT);
  const apiKey = process.env.CLOUDCLI_BOT_QMD_API_KEY?.trim();

  return createQmdExternalMemoryProvider({
    baseUrl,
    ...(collections.length > 0 ? { collections } : {}),
    searchMode,
    timeoutMs,
    scoreDiscount,
    ...(apiKey ? { apiKey } : {}),
  });
}
