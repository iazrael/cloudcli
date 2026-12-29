/**
 * Workspace Markdown chunking & hybrid retrieval index (`<workspace>/.bot/index.db`)
 * plus pluggable Embedding and External Memory Provider contracts (Phase 3):
 *
 * - Incrementally chunks `<workspace>/MEMORY.md`, `.bot/episodes/YYYY-MM-DD.md`,
 *   and `.bot/knowledge/**\/*.md` by H1/H2/H3 heading boundaries with mtime + SHA-256 tracking.
 * - Zero-config fallback: SQLite FTS5 (CJK 2-gram + 3-gram + Latin tokens, BM25 + coverage + recency).
 * - Optional hybrid mode: when a `BotEmbeddingProvider` is configured (local Ollama / oMLX or cloud
 *   OpenAI-compatible `/v1/embeddings`), combines FTS5 BM25 and cosine vector similarity via
 *   Reciprocal Rank Fusion (RRF), degrading gracefully to pure FTS5 if the endpoint is unavailable.
 * - Crash-safe & rebuildable: deleting `.bot/index.db` triggers transparent full reconstruction
 *   from workspace Markdown files; explicit `rebuildWorkspace` uses atomic temp-DB + rename.
 * - External memory adapter slot (`BotExternalMemoryProvider`): lets Mem0 / OpenMemory / custom
 *   providers participate in recall & retain mirroring while local Markdown remains authoritative.
 *
 * Consumers: `bot-memory-manager.service.ts`, `server/modules/bots/index.ts`, and Phase 3 tests.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import type {
  BotEmbeddingProvider,
  BotExternalDocumentReadResult,
  BotExternalMemoryProvider,
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryLedgerRecord,
  BotMemoryRecallHit,
  BotMemoryTier,
  BotWorkspaceMarkdownIndex,
  WorkspaceLedgerListOptions,
  WorkspaceLedgerRebuildInput,
  WorkspaceMarkdownIndexSyncResult,
  WorkspaceMarkdownRecallInput,
} from '@/shared/types.js';
import { getErrorCode, isExistingDirectory } from '@/shared/utils.js';

import {
  ensureGitExcludeForBotDir,
  getBotEpisodesDirPath,
  getBotMemoryFilePath,
} from './bot-workspace.store.js';
import { recordBotMetric } from './bot-telemetry.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_INDEX_SCHEMA_VERSION = '4';
const MAX_CHUNK_CHARS = 1200;
const RRF_K = 60;
const DEFAULT_MIN_VECTOR_ONLY_COSINE = 0.3;
const DEFAULT_EMBEDDING_BATCH_SIZE = 32;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 8_000;
const DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS = 3_000;

const BOT_META_DIR_NAME = '.bot';
const KNOWLEDGE_DIR_NAME = 'knowledge';
const WORKSPACE_INDEX_DB_FILENAME = 'index.db';

const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const LATIN_OR_DIGIT_PATTERN = /[A-Za-z0-9_]+/g;

const WORKSPACE_INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS index_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS md_files (
  rel_path TEXT PRIMARY KEY NOT NULL,
  mtime_ms INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  chunk_count INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS md_chunks (
  chunk_id TEXT PRIMARY KEY NOT NULL,
  rel_path TEXT NOT NULL,
  heading_path TEXT NOT NULL,
  tier TEXT NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  search_tokens TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL,
  embedding_json TEXT,
  embedding_dim INTEGER,
  embedding_model TEXT
);

CREATE INDEX IF NOT EXISTS idx_md_chunks_rel_path ON md_chunks(rel_path);
CREATE INDEX IF NOT EXISTS idx_md_chunks_tier_category ON md_chunks(tier, category, recorded_at_ms DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS md_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  heading_path,
  content,
  search_tokens,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS applied_ops (
  op_id TEXT PRIMARY KEY NOT NULL,
  record_id TEXT NOT NULL,
  op TEXT NOT NULL,
  record_json TEXT,
  applied_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invalidated_tombstones (
  record_id TEXT PRIMARY KEY NOT NULL,
  invalidated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_records (
  record_id TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  importance INTEGER NOT NULL,
  tags_json TEXT NOT NULL,
  source_session_id TEXT,
  when_condition TEXT,
  evidence_note TEXT,
  last_op_id TEXT,
  source_type TEXT,
  principal TEXT,
  trust_level TEXT,
  supersedes_record_id TEXT,
  invalidated INTEGER NOT NULL DEFAULT 0,
  invalidated_at_ms INTEGER,
  recorded_at_ms INTEGER NOT NULL,
  embedding_json TEXT,
  embedding_dim INTEGER,
  embedding_model TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_records_active_recent
  ON memory_records(invalidated, recorded_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_memory_records_tier_category
  ON memory_records(invalidated, tier, category, recorded_at_ms DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  record_id UNINDEXED,
  content,
  tags,
  when_condition,
  evidence_note,
  search_tokens,
  tokenize = 'unicode61'
);
`;

/**
 * Structured chunk produced from a workspace Markdown document (`MEMORY.md`,
 * `.bot/episodes/*.md`, or `.bot/knowledge/**\/*.md`).
 */
export type MarkdownChunk = {
  chunkId: string;
  relPath: string;
  headingPath: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  recordedAtMs: number;
};

type StoredLedgerRecordRow = {
  record_id: string;
  bot_id: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: number;
  tags_json: string;
  source_session_id: string | null;
  when_condition: string | null;
  evidence_note: string | null;
  last_op_id: string | null;
  source_type: string | null;
  principal: string | null;
  trust_level: string | null;
  supersedes_record_id: string | null;
  invalidated: number;
  invalidated_at_ms: number | null;
  recorded_at_ms: number;
  embedding_json: string | null;
  embedding_dim: number | null;
  embedding_model: string | null;
};

type FtsLedgerMatchRow = StoredLedgerRecordRow & {
  bm25_rank: number;
};

type StoredChunkRow = {
  chunk_id: string;
  rel_path: string;
  heading_path: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  search_tokens: string;
  recorded_at_ms: number;
  embedding_json: string | null;
  embedding_dim: number | null;
  embedding_model: string | null;
};

type FtsChunkRow = StoredChunkRow & {
  bm25_rank: number;
};

type DiscoveredMarkdownFile = {
  absPath: string;
  relPath: string;
  mtimeMs: number;
};

/**
 * Resolves `<projectPath>/.bot/index.db` — the derived workspace Markdown hybrid index.
 * Consumed by `markdown-hybrid-index.service.ts` and tests.
 */
export function getBotWorkspaceIndexDbPath(projectPath: string): string {
  return path.join(projectPath, BOT_META_DIR_NAME, WORKSPACE_INDEX_DB_FILENAME);
}

/**
 * Resolves `<projectPath>/.bot/knowledge` — long-term topic notes indexed by `.bot/index.db`.
 * Consumed by `markdown-hybrid-index.service.ts`, `bot-memory-manager.service.ts`, and tests.
 */
export function getBotKnowledgeDirPath(projectPath: string): string {
  return path.join(projectPath, BOT_META_DIR_NAME, KNOWLEDGE_DIR_NAME);
}

function extractSearchTokens(text: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (token: string) => {
    if (token && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  };

  for (const match of text.matchAll(LATIN_OR_DIGIT_PATTERN)) {
    add(match[0].toLowerCase());
  }

  for (const match of text.matchAll(CJK_RUN_PATTERN)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      add(chars[0]!);
      continue;
    }
    for (let index = 0; index < chars.length - 1; index += 1) {
      add(`${chars[index]}${chars[index + 1]}`);
    }
    for (let index = 0; index < chars.length - 2; index += 1) {
      add(`${chars[index]}${chars[index + 1]}${chars[index + 2]}`);
    }
  }

  return tokens;
}

function escapeFtsPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function buildFtsQuery(tokens: readonly string[], operator: 'AND' | 'OR'): string | null {
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((token) => escapeFtsPhrase(token)).join(` ${operator} `);
}

function computeRecencyScore(recordedAtMs: number, nowMs: number, tier: BotMemoryTier): number {
  const ageDays = Math.max(0, (nowMs - recordedAtMs) / DAY_MS);
  const halfLifeDays = tier === 'semantic' ? 120 : 14;
  return Math.exp(-ageDays / halfLifeDays);
}

/** Shared importance + recency score used for empty-query fallback across ledger and workspace chunks. */
function computeTierWeightedFallbackScore(
  importance: number,
  recordedAtMs: number,
  nowMs: number,
  tier: BotMemoryTier,
): number {
  const importanceScore = importance / 5;
  const recencyScore = computeRecencyScore(recordedAtMs, nowMs, tier);
  return tier === 'semantic'
    ? Number((importanceScore * 0.68 + recencyScore * 0.32).toFixed(4))
    : Number((importanceScore * 0.45 + recencyScore * 0.55).toFixed(4));
}

/** Shared BM25 + token-coverage + importance + recency ranker for ledger FTS5 rows. */
function scoreLedgerFtsRow(
  row: FtsLedgerMatchRow,
  queryTokens: readonly string[],
  nowMs: number,
): number {
  const rawRelevance = Math.max(0, -row.bm25_rank);
  const bm25Score = rawRelevance > 0 ? rawRelevance / (1 + rawRelevance) : 0.35;
  const coverageScore = computeLedgerTokenCoverage(queryTokens, row);
  const textScore = bm25Score * 0.55 + coverageScore * 0.45;
  const importanceScore = row.importance / 5;
  const recencyScore = computeRecencyScore(row.recorded_at_ms, nowMs, row.tier);
  return row.tier === 'semantic'
    ? Number((textScore * 0.60 + importanceScore * 0.28 + recencyScore * 0.12).toFixed(4))
    : Number((textScore * 0.58 + importanceScore * 0.18 + recencyScore * 0.24).toFixed(4));
}

function computeTokenCoverage(queryTokens: readonly string[], headingPath: string, content: string): number {
  if (queryTokens.length === 0) {
    return 1;
  }
  const docTokens = new Set(extractSearchTokens(`${headingPath} ${content}`));
  let matched = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) {
      matched += 1;
    }
  }
  return matched / queryTokens.length;
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    console.warn('[BotWorkspaceIndex] Invalid ledger tags, ignoring tags.');
    return [];
  }
}

function buildLedgerSearchTokens(record: BotMemoryLedgerRecord): string {
  const combined = [
    record.content,
    record.tags.join(' '),
    record.whenCondition ?? '',
    record.evidenceNote ?? '',
  ].join(' ');
  return extractSearchTokens(combined).join(' ');
}

function buildLedgerEmbeddingText(input: {
  content: string;
  whenCondition?: string | null;
  tags: readonly string[];
}): string {
  const parts: string[] = [];
  const when = input.whenCondition?.trim();
  if (when) {
    parts.push(`When: ${when}`);
  }
  if (input.tags.length > 0) {
    parts.push(`Tags: ${input.tags.join(', ')}`);
  }
  parts.push(input.content.trim());
  return parts.join('\n');
}

function computeLedgerTokenCoverage(
  queryTokens: readonly string[],
  row: StoredLedgerRecordRow,
): number {
  if (queryTokens.length === 0) {
    return 1;
  }
  const combined = [
    row.content,
    parseTagsJson(row.tags_json).join(' '),
    row.when_condition ?? '',
    row.evidence_note ?? '',
  ].join(' ');
  const docTokens = new Set(extractSearchTokens(combined));
  let matched = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) {
      matched += 1;
    }
  }
  return matched / queryTokens.length;
}

function mapInspectRow(row: StoredLedgerRecordRow): BotMemoryInspectRecord {
  return {
    recordId: row.record_id,
    botId: row.bot_id,
    tier: row.tier,
    category: row.category,
    content: row.content,
    importance: row.importance,
    tags: parseTagsJson(row.tags_json),
    ...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
    ...(row.when_condition ? { whenCondition: row.when_condition } : {}),
    ...(row.evidence_note ? { evidenceNote: row.evidence_note } : {}),
    ...(row.last_op_id ? { lastOpId: row.last_op_id } : {}),
    ...(row.source_type ? { sourceType: row.source_type as BotMemoryLedgerRecord['sourceType'] } : {}),
    ...(row.principal ? { principal: row.principal } : {}),
    ...(row.trust_level ? { trustLevel: row.trust_level as BotMemoryLedgerRecord['trustLevel'] } : {}),
    ...(row.supersedes_record_id ? { supersedesRecordId: row.supersedes_record_id } : {}),
    invalidated: row.invalidated === 1,
    ...(row.invalidated_at_ms !== null ? { invalidatedAtMs: row.invalidated_at_ms } : {}),
    recordedAtMs: row.recorded_at_ms,
  };
}

/**
 * Computes cosine similarity between two equal-length numeric vectors (`[-1, 1]`).
 * Returns `0` for mismatched dimensions or zero-norm vectors.
 */
export function computeCosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) {
    return 0;
  }
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    dot += a * b;
    normLeft += a * a;
    normRight += b * b;
  }
  const denom = Math.sqrt(normLeft) * Math.sqrt(normRight);
  if (!Number.isFinite(denom) || denom <= 0) {
    return 0;
  }
  return dot / denom;
}

function parseEmbeddingJson(raw: string | null): number[] | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return null;
    }
    const vector: number[] = [];
    for (const item of parsed) {
      if (typeof item !== 'number' || !Number.isFinite(item)) {
        return null;
      }
      vector.push(item);
    }
    return vector;
  } catch {
    console.warn('[BotWorkspaceIndex] Invalid stored embedding, skipping vector.');
    return null;
  }
}

function rankRowsByVectorCosine<
  Row extends { embedding_json: string | null; recorded_at_ms: number },
>(
  rows: Row[],
  queryVec: number[],
  minVectorCosine: number,
  topK: number,
): Array<{ row: Row; cosine: number }> {
  return rows
    .map((row) => {
      const vec = parseEmbeddingJson(row.embedding_json);
      const cosine = vec ? computeCosineSimilarity(queryVec, vec) : 0;
      return { row, cosine };
    })
    .filter((item) => item.cosine >= minVectorCosine)
    .sort((left, right) => right.cosine - left.cosine || right.row.recorded_at_ms - left.row.recorded_at_ms)
    .slice(0, topK);
}

function fuseFtsAndVectorRrf<Row>(args: {
  ftsRanked: Array<{ row: Row; ftsScore: number }>;
  vectorRanked: Array<{ row: Row; cosine: number }>;
  getId: (row: Row) => string;
  getRecordedAtMs: (row: Row) => number;
  rrfWeight: number;
  cosineWeight: number;
  extraScore: (row: Row) => number;
  limit: number;
}): Array<{ row: Row; score: number }> {
  const candidates = new Map<string, {
    row: Row;
    ftsRank?: number;
    vectorRank?: number;
    cosine?: number;
  }>();

  args.ftsRanked.forEach((entry, index) => {
    candidates.set(args.getId(entry.row), {
      row: entry.row,
      ftsRank: index + 1,
    });
  });

  args.vectorRanked.forEach((entry, index) => {
    const id = args.getId(entry.row);
    const existing = candidates.get(id);
    if (existing) {
      existing.vectorRank = index + 1;
      existing.cosine = entry.cosine;
    } else {
      candidates.set(id, {
        row: entry.row,
        vectorRank: index + 1,
        cosine: entry.cosine,
      });
    }
  });

  // Normalize RRF onto ~[0, 1] so hybrid hits compare fairly across FTS5 and vector paths.
  const maxPossibleRrf = (1 / (RRF_K + 1)) * 2;
  return Array.from(candidates.values())
    .map((entry) => {
      const rrf = (entry.ftsRank ? 1 / (RRF_K + entry.ftsRank) : 0)
        + (entry.vectorRank ? 1 / (RRF_K + entry.vectorRank) : 0);
      const normalizedRrf = rrf / maxPossibleRrf;
      const cosineBonus = entry.cosine ? Math.max(0, entry.cosine) * args.cosineWeight : 0;
      const fused = Math.min(1, normalizedRrf * args.rrfWeight + cosineBonus + args.extraScore(entry.row));
      return {
        row: entry.row,
        score: Number(fused.toFixed(4)),
      };
    })
    .sort((left, right) =>
      right.score - left.score || args.getRecordedAtMs(right.row) - args.getRecordedAtMs(left.row),
    )
    .slice(0, args.limit);
}

function stripCommentsAndBoilerplate(raw: string): string {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, '');
  const lines = withoutComments
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return true;
      }
      // Drop pure helper/header blockquotes emitted by default workspace templates.
      if (trimmed.startsWith('> ') && (
        trimmed.includes('Core long-term memory:')
        || trimmed.includes('由 CloudCLI 自动整理')
        || trimmed.includes('本文件保存该 Bot')
      )) {
        return false;
      }
      return true;
    });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function splitIntoBoundedParts(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.length <= maxChars) {
    return [trimmed];
  }

  const paragraphs = trimmed.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const parts: string[] = [];
  let current = '';

  const flush = () => {
    if (current.trim()) {
      parts.push(current.trim());
      current = '';
    }
  };

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      flush();
      for (let offset = 0; offset < para.length; offset += maxChars) {
        const slice = para.slice(offset, offset + maxChars).trim();
        if (slice) {
          parts.push(slice);
        }
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length > maxChars) {
      flush();
      current = para;
    } else {
      current = candidate;
    }
  }
  flush();
  return parts;
}

function inferTierAndCategory(
  relPath: string,
  headingPath: string,
): { tier: BotMemoryTier; category: BotMemoryCategory } {
  const normalizedRel = relPath.replace(/\\/g, '/').toLowerCase();
  const normalizedHeading = headingPath.toLowerCase();

  if (normalizedRel.startsWith('.bot/episodes/')) {
    return { tier: 'episodic', category: 'experience' };
  }
  if (normalizedRel === '.bot/memory.md' || normalizedRel === 'memory.md') {
    if (
      normalizedHeading.includes('preference')
      || normalizedHeading.includes('principle')
      || normalizedHeading.includes('偏好')
      || normalizedHeading.includes('习惯')
    ) {
      return { tier: 'semantic', category: 'preference' };
    }
    return { tier: 'semantic', category: 'decision' };
  }
  if (
    normalizedRel.includes('decision')
    || normalizedRel.includes('adr')
    || normalizedHeading.includes('决策')
    || normalizedHeading.includes('架构')
  ) {
    return { tier: 'semantic', category: 'decision' };
  }
  return { tier: 'semantic', category: 'experience' };
}

function inferRecordedAtMs(relPath: string, fallbackMtimeMs: number): number {
  const normalizedRel = relPath.replace(/\\/g, '/');
  const dateMatch = /\.bot\/episodes\/(\d{4})-(\d{2})-(\d{2})\.md$/i.exec(normalizedRel);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    const parsed = Date.UTC(year, month - 1, day, 12, 0, 0);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallbackMtimeMs;
}

/**
 * Splits a Markdown document into heading-scoped chunks (H1 / H2 / H3) suitable for
 * both FTS5 BM25 indexing and dense vector embeddings.
 * Consumed by `markdown-hybrid-index.service.ts` and unit tests.
 */
export function chunkMarkdownDocument(input: {
  relPath: string;
  markdown: string;
  mtimeMs: number;
}): MarkdownChunk[] {
  const normalizedRel = input.relPath.replace(/\\/g, '/');
  const recordedAtMs = inferRecordedAtMs(normalizedRel, input.mtimeMs);
  const headingStack: Array<{ level: number; text: string }> = [];
  const rawSections: Array<{ headingPath: string; bodyLines: string[] }> = [];

  let currentLines: string[] = [];
  const commitSection = () => {
    const body = stripCommentsAndBoilerplate(currentLines.join('\n'));
    currentLines = [];
    if (!body) {
      return;
    }
    const headingPath = headingStack.map((item) => item.text).join(' > ') || path.basename(normalizedRel);
    rawSections.push({ headingPath, bodyLines: [body] });
  };

  for (const rawLine of input.markdown.split(/\r?\n/)) {
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(rawLine.trim());
    if (headingMatch) {
      commitSection();
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
      continue;
    }
    currentLines.push(rawLine);
  }
  commitSection();

  const chunks: MarkdownChunk[] = [];
  let seq = 0;
  for (const section of rawSections) {
    const { tier, category } = inferTierAndCategory(normalizedRel, section.headingPath);
    const parts = splitIntoBoundedParts(section.bodyLines.join('\n'), MAX_CHUNK_CHARS);
    for (const part of parts) {
      chunks.push({
        chunkId: `md:${normalizedRel}#${seq}`,
        relPath: normalizedRel,
        headingPath: section.headingPath,
        tier,
        category,
        content: part,
        recordedAtMs,
      });
      seq += 1;
    }
  }

  return chunks;
}

function collectMarkdownFilesRecursively(
  rootDir: string,
  baseProjectPath: string,
  out: DiscoveredMarkdownFile[],
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFilesRecursively(fullPath, baseProjectPath, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) {
      continue;
    }
    const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
    if (!stat) continue;
    out.push({
      absPath: fullPath,
      relPath: path.relative(baseProjectPath, fullPath).replace(/\\/g, '/'),
      mtimeMs: Math.floor(stat.mtimeMs),
    });
  }
}

function discoverWorkspaceMarkdownFiles(projectPath: string): DiscoveredMarkdownFile[] {
  const files: DiscoveredMarkdownFile[] = [];
  const memoryPath = getBotMemoryFilePath(projectPath);
  const stat = fs.statSync(memoryPath, { throwIfNoEntry: false });
  if (stat?.isFile()) {
    files.push({
      absPath: memoryPath,
      relPath: '.bot/MEMORY.md',
      mtimeMs: Math.floor(stat.mtimeMs),
    });
  }

  collectMarkdownFilesRecursively(getBotEpisodesDirPath(projectPath), projectPath, files);
  collectMarkdownFilesRecursively(getBotKnowledgeDirPath(projectPath), projectPath, files);

  files.sort((left, right) => left.relPath.localeCompare(right.relPath));
  return files;
}

function openWorkspaceIndexDatabase(dbPath: string, options: { wal?: boolean } = {}): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  if (options.wal !== false) {
    try {
      db.pragma('journal_mode = WAL');
    } catch (error) {
      console.warn('[BotWorkspaceIndex] WAL unavailable, using default journal:', error);
    }
  } else {
    db.pragma('journal_mode = DELETE');
  }
  db.pragma('busy_timeout = 5000');
  db.exec(WORKSPACE_INDEX_SCHEMA_SQL);
  db.prepare(
    `INSERT INTO index_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO NOTHING`,
  ).run(WORKSPACE_INDEX_SCHEMA_VERSION);
  db.prepare(
    `INSERT INTO index_meta (key, value) VALUES ('ledger_applied_byte_offset', '0')
     ON CONFLICT(key) DO NOTHING`,
  ).run();
  return db;
}

function applyLedgerRecordInsideTx(
  db: Database.Database,
  record: BotMemoryLedgerRecord,
  embedding: number[] | null = null,
  embeddingModel: string | null = null,
): boolean {
  const opInsert = db
    .prepare(
      `INSERT OR IGNORE INTO applied_ops (op_id, record_id, op, record_json, applied_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(record.opId, record.recordId, record.op, JSON.stringify(record), record.recordedAtMs);

  if (opInsert.changes === 0) {
    return false;
  }

  const markInvalidated = (targetId: string, atMs: number, opId?: string) => {
    db.prepare(
      `INSERT INTO invalidated_tombstones (record_id, invalidated_at_ms)
       VALUES (?, ?)
       ON CONFLICT(record_id) DO NOTHING`,
    ).run(targetId, atMs);
    db.prepare(
      `UPDATE memory_records
       SET invalidated = 1,
           invalidated_at_ms = COALESCE(invalidated_at_ms, ?),
           last_op_id = COALESCE(?, last_op_id),
           embedding_json = NULL,
           embedding_dim = NULL,
           embedding_model = NULL
       WHERE record_id = ?`,
    ).run(atMs, opId ?? null, targetId);
    db.prepare('DELETE FROM memory_fts WHERE record_id = ?').run(targetId);
  };

  if (record.op === 'invalidate') {
    const targetId = record.targetRecordId ?? record.recordId;
    markInvalidated(targetId, record.recordedAtMs, record.opId);
    return true;
  }

  // Single-event atomic replacement: invalidate the superseded entry before inserting the new one.
  if (record.supersedesRecordId) {
    markInvalidated(record.supersedesRecordId, record.recordedAtMs, record.opId);
  }

  const tombstone = db
    .prepare('SELECT invalidated_at_ms FROM invalidated_tombstones WHERE record_id = ?')
    .get(record.recordId) as { invalidated_at_ms: number } | undefined;

  const isInvalidated = tombstone !== undefined;
  const tagsJson = JSON.stringify(record.tags);
  const storedEmbedding = !isInvalidated && embedding ? embedding : null;
  const storedEmbeddingModel = storedEmbedding ? embeddingModel : null;

  db.prepare(
    `INSERT INTO memory_records (
       record_id, bot_id, tier, category, content, importance, tags_json,
       source_session_id, when_condition, evidence_note,
       last_op_id, source_type, principal, trust_level, supersedes_record_id,
       invalidated, invalidated_at_ms, recorded_at_ms,
       embedding_json, embedding_dim, embedding_model
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(record_id) DO UPDATE SET
       tier = excluded.tier,
       category = excluded.category,
       content = excluded.content,
       importance = excluded.importance,
       tags_json = excluded.tags_json,
       source_session_id = excluded.source_session_id,
       when_condition = excluded.when_condition,
       evidence_note = excluded.evidence_note,
       last_op_id = excluded.last_op_id,
       source_type = excluded.source_type,
       principal = excluded.principal,
       trust_level = excluded.trust_level,
       supersedes_record_id = excluded.supersedes_record_id,
       invalidated = CASE WHEN memory_records.invalidated = 1 OR excluded.invalidated = 1 THEN 1 ELSE 0 END,
       invalidated_at_ms = COALESCE(memory_records.invalidated_at_ms, excluded.invalidated_at_ms),
       recorded_at_ms = excluded.recorded_at_ms,
       embedding_json = CASE WHEN memory_records.invalidated = 1 OR excluded.invalidated = 1 THEN NULL ELSE excluded.embedding_json END,
       embedding_dim = CASE WHEN memory_records.invalidated = 1 OR excluded.invalidated = 1 THEN NULL ELSE excluded.embedding_dim END,
       embedding_model = CASE WHEN memory_records.invalidated = 1 OR excluded.invalidated = 1 THEN NULL ELSE excluded.embedding_model END`,
  ).run(
    record.recordId,
    record.botId,
    record.tier,
    record.category,
    record.content,
    record.importance,
    tagsJson,
    record.sourceSessionId ?? null,
    record.whenCondition ?? null,
    record.evidenceNote ?? null,
    record.opId,
    record.sourceType ?? null,
    record.principal ?? null,
    record.trustLevel ?? null,
    record.supersedesRecordId ?? null,
    isInvalidated ? 1 : 0,
    tombstone?.invalidated_at_ms ?? null,
    record.recordedAtMs,
    storedEmbedding ? JSON.stringify(storedEmbedding) : null,
    storedEmbedding ? storedEmbedding.length : null,
    storedEmbeddingModel,
  );

  db.prepare('DELETE FROM memory_fts WHERE record_id = ?').run(record.recordId);
  if (!isInvalidated) {
    db.prepare(
      `INSERT INTO memory_fts (record_id, content, tags, when_condition, evidence_note, search_tokens)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      record.recordId,
      record.content,
      record.tags.join(' '),
      record.whenCondition ?? '',
      record.evidenceNote ?? '',
      buildLedgerSearchTokens(record),
    );
  }

  return true;
}

function setLedgerAppliedOffset(db: Database.Database, offset: number): void {
  setMetaValue(db, 'ledger_applied_byte_offset', String(Math.max(0, Math.floor(offset))));
}

function readMetaValue(db: Database.Database, key: string): string | null {
  const row = db
    .prepare('SELECT value FROM index_meta WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function setMetaValue(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO index_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

function removeFileChunksInsideTx(db: Database.Database, relPath: string): void {
  const existing = db
    .prepare('SELECT chunk_id FROM md_chunks WHERE rel_path = ?')
    .all(relPath) as Array<{ chunk_id: string }>;
  const deleteFts = db.prepare('DELETE FROM md_chunks_fts WHERE chunk_id = ?');
  for (const row of existing) {
    deleteFts.run(row.chunk_id);
  }
  db.prepare('DELETE FROM md_chunks WHERE rel_path = ?').run(relPath);
  db.prepare('DELETE FROM md_files WHERE rel_path = ?').run(relPath);
}

function insertFileChunksInsideTx(
  db: Database.Database,
  fileMeta: { relPath: string; mtimeMs: number; sha256: string },
  chunks: MarkdownChunk[],
  embeddings: Array<number[] | null>,
  embeddingModel: string | null,
  nowMs: number,
): void {
  removeFileChunksInsideTx(db, fileMeta.relPath);

  const insertChunk = db.prepare(
    `INSERT INTO md_chunks (
       chunk_id, rel_path, heading_path, tier, category, content, search_tokens,
       recorded_at_ms, embedding_json, embedding_dim, embedding_model
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare(
    `INSERT INTO md_chunks_fts (chunk_id, heading_path, content, search_tokens)
     VALUES (?, ?, ?, ?)`,
  );

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const searchTokens = extractSearchTokens(`${chunk.headingPath} ${chunk.content}`).join(' ');
    const vector = embeddings[i] ?? null;
    insertChunk.run(
      chunk.chunkId,
      chunk.relPath,
      chunk.headingPath,
      chunk.tier,
      chunk.category,
      chunk.content,
      searchTokens,
      chunk.recordedAtMs,
      vector ? JSON.stringify(vector) : null,
      vector ? vector.length : null,
      vector ? embeddingModel : null,
    );
    insertFts.run(chunk.chunkId, chunk.headingPath, chunk.content, searchTokens);
  }

  db.prepare(
    `INSERT INTO md_files (rel_path, mtime_ms, sha256, chunk_count, updated_at_ms)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(fileMeta.relPath, fileMeta.mtimeMs, fileMeta.sha256, chunks.length, nowMs);
}

async function computeTextsEmbeddingsSafely(
  embeddingProvider: BotEmbeddingProvider | null | undefined,
  texts: readonly string[],
): Promise<{ vectors: Array<number[] | null>; embeddedCount: number }> {
  if (!embeddingProvider || texts.length === 0) {
    return { vectors: texts.map(() => null), embeddedCount: 0 };
  }
  const vectors: Array<number[] | null> = new Array<number[] | null>(texts.length).fill(null);
  let embeddedCount = 0;
  const totalBatches = Math.ceil(texts.length / DEFAULT_EMBEDDING_BATCH_SIZE);

  // Split into bounded sequential batches (matching oMLX's default embedding_batch_size)
  // so large rebuilds do not hit the per-request timeout; isolate failures per batch so
  // completed vectors are kept and only missing items are retried on the next sync.
  for (let start = 0; start < texts.length; start += DEFAULT_EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(start, start + DEFAULT_EMBEDDING_BATCH_SIZE);
    const batchIndex = Math.floor(start / DEFAULT_EMBEDDING_BATCH_SIZE) + 1;
    const batchStartedAtMs = Date.now();
    try {
      const result = await embeddingProvider.embed(batch);
      if (!Array.isArray(result) || result.length !== batch.length) {
        recordBotMetric('embedding.batch_degraded', {
          durationMs: Math.max(0, Date.now() - batchStartedAtMs),
        });
        console.warn('[BotWorkspaceIndex] Embedding batch shape mismatch; leaving batch for retry:', {
          model: embeddingProvider.modelId,
          batchIndex,
          totalBatches,
          expected: batch.length,
          received: Array.isArray(result) ? result.length : typeof result,
        });
        continue;
      }
      recordBotMetric('embedding.batch', {
        durationMs: Math.max(0, Date.now() - batchStartedAtMs),
      });
      for (let i = 0; i < batch.length; i += 1) {
        const vec = result[i];
        if (Array.isArray(vec) && vec.length > 0 && vec.every((n) => typeof n === 'number' && Number.isFinite(n))) {
          vectors[start + i] = vec;
          embeddedCount += 1;
        }
      }
    } catch (error) {
      recordBotMetric('embedding.batch_degraded', {
        durationMs: Math.max(0, Date.now() - batchStartedAtMs),
      });
      console.warn('[BotWorkspaceIndex] Embedding batch failed; keeping prior batches and continuing with FTS5 fallback:', {
        model: embeddingProvider.modelId,
        batchIndex,
        totalBatches,
        batchSize: batch.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { vectors, embeddedCount };
}

async function computeChunkEmbeddingsSafely(
  embeddingProvider: BotEmbeddingProvider | null | undefined,
  chunks: MarkdownChunk[],
): Promise<{ vectors: Array<number[] | null>; embeddedCount: number }> {
  if (!embeddingProvider || chunks.length === 0) {
    return { vectors: chunks.map(() => null), embeddedCount: 0 };
  }
  const inputs = chunks.map((chunk) => `${chunk.headingPath}\n${chunk.content}`);
  return computeTextsEmbeddingsSafely(embeddingProvider, inputs);
}

function resolveEnvMinVectorCosine(): number {
  const raw = process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE?.trim();
  if (!raw) {
    return DEFAULT_MIN_VECTOR_ONLY_COSINE;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_MIN_VECTOR_ONLY_COSINE;
  }
  return parsed;
}

/**
 * Creates a workspace Markdown hybrid retrieval index backed by `<workspace>/.bot/index.db`.
 * Supports incremental mtime/SHA-256 sync, atomic full rebuild, CJK+Latin FTS5 BM25 recall,
 * and optional dense-vector RRF reranking across both Markdown chunks and ledger records.
 */
export function createWorkspaceMarkdownIndex(options: {
  embeddingProvider?: BotEmbeddingProvider | (() => BotEmbeddingProvider | null) | null;
  minVectorCosine?: number | (() => number);
} = {}): BotWorkspaceMarkdownIndex {
  const resolveEmbeddingProvider = (): BotEmbeddingProvider | null => (
    typeof options.embeddingProvider === 'function'
      ? options.embeddingProvider()
      : (options.embeddingProvider ?? null)
  );
  const resolveMinVectorCosine = (): number => {
    const candidate = typeof options.minVectorCosine === 'function'
      ? options.minVectorCosine()
      : options.minVectorCosine;
    if (
      typeof candidate === 'number'
      && Number.isFinite(candidate)
      && candidate >= 0
      && candidate <= 1
    ) {
      return candidate;
    }
    return resolveEnvMinVectorCosine();
  };
  const openDbs = new Map<string, Database.Database>();

  const embedQuery = async (query: string): Promise<number[] | null> => {
    const embeddingProvider = resolveEmbeddingProvider();
    const trimmed = query.trim();
    if (!embeddingProvider || !trimmed) {
      return null;
    }
    const queryStartedAtMs = Date.now();
    try {
      const queryVectors = await embeddingProvider.embed([trimmed]);
      const queryVec = queryVectors?.[0];
      const elapsedMs = Math.max(0, Date.now() - queryStartedAtMs);
      if (
        Array.isArray(queryVec)
        && queryVec.length > 0
        && queryVec.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        recordBotMetric('embedding.query', { durationMs: elapsedMs });
        return queryVec;
      }
      recordBotMetric('embedding.query_degraded', { durationMs: elapsedMs });
      return null;
    } catch (error) {
      recordBotMetric('embedding.query_degraded', {
        durationMs: Math.max(0, Date.now() - queryStartedAtMs),
      });
      console.warn('[BotWorkspaceIndex] Query embedding failed; degrading to FTS5 only:', {
        model: embeddingProvider.modelId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const ensureLedgerEmbeddingsSynced = async (
    db: Database.Database,
    embeddingProvider: BotEmbeddingProvider | null,
  ): Promise<{ embeddedCount: number; pendingCount: number }> => {
    if (!embeddingProvider) {
      return { embeddedCount: 0, pendingCount: 0 };
    }
    const storedModel = readMetaValue(db, 'ledger_embedding_model') ?? '';
    if (storedModel === embeddingProvider.modelId) {
      return { embeddedCount: 0, pendingCount: 0 };
    }

    const pendingRows = db
      .prepare(
        `SELECT record_id, content, tags_json, when_condition
         FROM memory_records
         WHERE invalidated = 0
           AND (embedding_json IS NULL OR embedding_model IS NULL OR embedding_model != ?)
         ORDER BY recorded_at_ms DESC, rowid DESC`,
      )
      .all(embeddingProvider.modelId) as Array<{
      record_id: string;
      content: string;
      tags_json: string;
      when_condition: string | null;
    }>;

    if (pendingRows.length === 0) {
      setMetaValue(db, 'ledger_embedding_model', embeddingProvider.modelId);
      return { embeddedCount: 0, pendingCount: 0 };
    }

    const texts = pendingRows.map((row) => buildLedgerEmbeddingText({
      content: row.content,
      whenCondition: row.when_condition,
      tags: parseTagsJson(row.tags_json),
    }));
    const { vectors, embeddedCount } = await computeTextsEmbeddingsSafely(embeddingProvider, texts);

    db.transaction(() => {
      const updateStmt = db.prepare(
        `UPDATE memory_records
         SET embedding_json = ?, embedding_dim = ?, embedding_model = ?
         WHERE record_id = ? AND invalidated = 0`,
      );
      for (let i = 0; i < pendingRows.length; i += 1) {
        const vec = vectors[i];
        if (!vec) {
          continue;
        }
        updateStmt.run(
          JSON.stringify(vec),
          vec.length,
          embeddingProvider.modelId,
          pendingRows[i]!.record_id,
        );
      }
      if (embeddedCount === pendingRows.length) {
        setMetaValue(db, 'ledger_embedding_model', embeddingProvider.modelId);
      }
    })();

    return { embeddedCount, pendingCount: pendingRows.length };
  };

  const normalizeKey = (projectPath: string): string => path.resolve(projectPath);

  const closeOne = (projectPath: string) => {
    const key = normalizeKey(projectPath);
    const existing = openDbs.get(key);
    if (existing) {
      try {
        existing.close();
      } catch (cleanupError) {
        console.warn('[BotWorkspaceIndex] Failed to close workspace index:', cleanupError);
      }
      openDbs.delete(key);
    }
  };

  const getDb = (projectPath: string): { db: Database.Database; recreated: boolean } => {
    const key = normalizeKey(projectPath);
    const dbPath = getBotWorkspaceIndexDbPath(key);
    const existing = openDbs.get(key);
    if (existing) {
      // If `.bot/index.db` was deleted externally while handle stayed cached, reopen cleanly.
      if (existing.open && fs.existsSync(dbPath)) {
        return { db: existing, recreated: false };
      }
      closeOne(key);
    }
    const existedOnDisk = fs.existsSync(dbPath);
    if (!existedOnDisk) {
      ensureGitExcludeForBotDir(key);
    }
    const db = openWorkspaceIndexDatabase(dbPath);
    openDbs.set(key, db);
    return { db, recreated: !existedOnDisk };
  };

  const populateDatabaseFromWorkspace = async (
    db: Database.Database,
    projectPath: string,
    fullSync: boolean,
    skipEmbeddings = false,
  ): Promise<WorkspaceMarkdownIndexSyncResult> => {
    const discovered = discoverWorkspaceMarkdownFiles(projectPath);
    const activeRelPaths = new Set(discovered.map((file) => file.relPath));

    const existingRows = fullSync
      ? []
      : (db.prepare('SELECT rel_path, mtime_ms, sha256, chunk_count FROM md_files').all() as Array<{
        rel_path: string;
        mtime_ms: number;
        sha256: string;
        chunk_count: number;
      }>);
    const existingByRel = new Map(existingRows.map((row) => [row.rel_path, row]));

    const embeddingProvider = resolveEmbeddingProvider();
    const currentEmbedModel = embeddingProvider?.modelId ?? '';
    const storedEmbedModel = readMetaValue(db, 'embedding_model') ?? '';
    const embeddingModelChanged = Boolean(currentEmbedModel) && currentEmbedModel !== storedEmbedModel;

    const removedRelPaths = existingRows
      .map((row) => row.rel_path)
      .filter((relPath) => !activeRelPaths.has(relPath));

    const changedFiles: Array<{
      relPath: string;
      mtimeMs: number;
      sha256: string;
      chunks: MarkdownChunk[];
    }> = [];

    for (const file of discovered) {
      const prev = existingByRel.get(file.relPath);
      if (
        !fullSync
        && !embeddingModelChanged
        && prev
        && prev.sha256 !== ''
        && prev.mtime_ms === file.mtimeMs
        && Math.abs(Date.now() - file.mtimeMs) > 2_000
      ) {
        continue;
      }
      let raw = '';
      try {
        raw = fs.readFileSync(file.absPath, 'utf8');
      } catch (error) {
        if (getErrorCode(error) === 'ENOENT') continue;
        throw error;
      }
      const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
      if (!fullSync && !embeddingModelChanged && prev && prev.sha256 === sha256) {
        db.prepare('UPDATE md_files SET mtime_ms = ? WHERE rel_path = ?').run(file.mtimeMs, file.relPath);
        continue;
      }
      const chunks = chunkMarkdownDocument({
        relPath: file.relPath,
        markdown: raw,
        mtimeMs: file.mtimeMs,
      });
      changedFiles.push({
        relPath: file.relPath,
        mtimeMs: file.mtimeMs,
        sha256,
        chunks,
      });
    }

    const allChangedChunks = changedFiles.flatMap((entry) => entry.chunks);
    const vectors: Array<number[] | null> = new Array<number[] | null>(allChangedChunks.length).fill(null);
    let embeddedCount = 0;

    if (!skipEmbeddings && embeddingProvider && allChangedChunks.length > 0) {
      // Reuse existing chunk vectors when only HTML anchor comments changed (`stripCommentsAndBoilerplate`
      // produces identical `headingPath + content`), avoiding duplicate embedding calls after anchor backfill.
      const reusableVectors = new Map<string, number[]>();
      if (!fullSync && !embeddingModelChanged) {
        const existingChunkStmt = db.prepare(
          `SELECT heading_path, content, embedding_json
           FROM md_chunks
           WHERE rel_path = ? AND embedding_model = ? AND embedding_json IS NOT NULL`,
        );
        for (const fileEntry of changedFiles) {
          const rows = existingChunkStmt.all(fileEntry.relPath, currentEmbedModel) as Array<{
            heading_path: string;
            content: string;
            embedding_json: string | null;
          }>;
          for (const row of rows) {
            const parsed = parseEmbeddingJson(row.embedding_json);
            if (parsed) {
              reusableVectors.set(`${fileEntry.relPath}\u0000${row.heading_path}\u0000${row.content}`, parsed);
            }
          }
        }
      }

      const pendingChunks: MarkdownChunk[] = [];
      const pendingIndices: number[] = [];
      for (let idx = 0; idx < allChangedChunks.length; idx += 1) {
        const chunk = allChangedChunks[idx]!;
        const cacheKey = `${chunk.relPath}\u0000${chunk.headingPath}\u0000${chunk.content}`;
        const cached = reusableVectors.get(cacheKey);
        if (cached) {
          vectors[idx] = cached;
          embeddedCount += 1;
        } else {
          pendingChunks.push(chunk);
          pendingIndices.push(idx);
        }
      }

      if (pendingChunks.length > 0) {
        const computed = await computeChunkEmbeddingsSafely(embeddingProvider, pendingChunks);
        for (let i = 0; i < pendingIndices.length; i += 1) {
          const vec = computed.vectors[i] ?? null;
          vectors[pendingIndices[i]!] = vec;
          if (vec) {
            embeddedCount += 1;
          }
        }
      }
    }

    const nowMs = Date.now();
    db.transaction(() => {
      for (const relPath of removedRelPaths) {
        removeFileChunksInsideTx(db, relPath);
      }

      let vecCursor = 0;
      for (const fileEntry of changedFiles) {
        const fileVectors = vectors.slice(vecCursor, vecCursor + fileEntry.chunks.length);
        vecCursor += fileEntry.chunks.length;
        // Clear stored sha256 when an active embedding provider left any chunk unembedded so
        // the next sync retries this file without re-embedding already-complete files.
        const hasMissingEmbedding = Boolean(currentEmbedModel) && fileVectors.some((vec) => vec === null);
        insertFileChunksInsideTx(
          db,
          {
            relPath: fileEntry.relPath,
            mtimeMs: fileEntry.mtimeMs,
            sha256: hasMissingEmbedding ? '' : fileEntry.sha256,
          },
          fileEntry.chunks,
          fileVectors,
          embeddingProvider && !skipEmbeddings ? embeddingProvider.modelId : null,
          nowMs,
        );
      }

      if (currentEmbedModel && !skipEmbeddings && embeddedCount === allChangedChunks.length) {
        setMetaValue(db, 'embedding_model', currentEmbedModel);
      }
    })();

    const countRow = db.prepare('SELECT COUNT(*) AS count FROM md_chunks').get() as { count: number };
    return {
      indexedFiles: changedFiles.length,
      removedFiles: removedRelPaths.length,
      totalChunks: countRow.count,
      embeddedChunks: embeddedCount,
      rebuilt: fullSync,
    };
  };

  const rebuildWorkspace = async (
    projectPath: string,
    ledger?: WorkspaceLedgerRebuildInput,
  ): Promise<{
    indexedFiles: number;
    totalChunks: number;
    embeddedChunks: number;
    indexedLedgerCount: number;
  }> => {
    if (!isExistingDirectory(projectPath)) {
      return { indexedFiles: 0, totalChunks: 0, embeddedChunks: 0, indexedLedgerCount: 0 };
    }

    closeOne(projectPath);
    ensureGitExcludeForBotDir(projectPath);
    const dbPath = getBotWorkspaceIndexDbPath(projectPath);
    const tempDbPath = `${dbPath}.${process.pid}.${randomUUID()}.rebuild`;
    let tempDb: Database.Database | null = null;

    try {
      tempDb = openWorkspaceIndexDatabase(tempDbPath, { wal: false });
      let indexedLedgerCount = 0;
      if (ledger) {
        indexedLedgerCount = tempDb.transaction(() => {
          for (const record of ledger.records) {
            applyLedgerRecordInsideTx(tempDb!, record);
          }
          setLedgerAppliedOffset(tempDb!, ledger.finalByteOffset);
          const activeRow = tempDb!
            .prepare('SELECT COUNT(*) AS count FROM memory_records WHERE invalidated = 0')
            .get() as { count: number };
          return activeRow.count;
        })();
        await ensureLedgerEmbeddingsSynced(tempDb, resolveEmbeddingProvider());
      }
      const result = await populateDatabaseFromWorkspace(tempDb, projectPath, true);
      tempDb.close();
      tempDb = null;

      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(sidecar)) {
          fs.unlinkSync(sidecar);
        }
      }
      fs.renameSync(tempDbPath, dbPath);
      return {
        indexedFiles: result.indexedFiles,
        totalChunks: result.totalChunks,
        embeddedChunks: result.embeddedChunks,
        indexedLedgerCount,
      };
    } catch (error) {
      if (tempDb) {
        try {
          tempDb.close();
        } catch (cleanupError) {
          console.warn('[BotWorkspaceIndex] Failed to close temporary index:', cleanupError);
        }
      }
      for (const leftover of [tempDbPath, `${tempDbPath}-wal`, `${tempDbPath}-shm`]) {
        if (fs.existsSync(leftover)) {
          try {
            fs.unlinkSync(leftover);
          } catch (cleanupError) {
            console.warn('[BotWorkspaceIndex] Failed to remove temporary index file:', cleanupError);
          }
        }
      }
      throw error;
    }
  };

  const syncWorkspaceInternal = async (
    projectPath: string,
    syncOptions: { skipEmbeddings?: boolean } = {},
  ): Promise<WorkspaceMarkdownIndexSyncResult> => {
    if (!isExistingDirectory(projectPath)) {
      return { indexedFiles: 0, removedFiles: 0, totalChunks: 0, embeddedChunks: 0, rebuilt: false };
    }

    const { db, recreated } = getDb(projectPath);
    const schemaVersion = readMetaValue(db, 'schema_version');
    if (schemaVersion !== WORKSPACE_INDEX_SCHEMA_VERSION) {
      const rebuilt = await rebuildWorkspace(projectPath);
      return {
        indexedFiles: rebuilt.indexedFiles,
        removedFiles: 0,
        totalChunks: rebuilt.totalChunks,
        embeddedChunks: rebuilt.embeddedChunks,
        rebuilt: true,
      };
    }

    const result = await populateDatabaseFromWorkspace(
      db,
      projectPath,
      recreated,
      syncOptions.skipEmbeddings === true,
    );
    return {
      ...result,
      rebuilt: recreated,
    };
  };

  const syncWorkspace = (projectPath: string): Promise<WorkspaceMarkdownIndexSyncResult> => (
    syncWorkspaceInternal(projectPath)
  );

  const recallWorkspace = async (input: WorkspaceMarkdownRecallInput): Promise<BotMemoryRecallHit[]> => {
    if (!isExistingDirectory(input.projectPath)) {
      return [];
    }

    // When `precomputedQueryVector === null`, the query embedding probe already failed on this
    // recall turn: index new/edited Markdown files into FTS5 immediately without a second HTTP timeout.
    await syncWorkspaceInternal(input.projectPath, {
      skipEmbeddings: input.precomputedQueryVector === null,
    });
    const { db } = getDb(input.projectPath);
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 8)));
    const nowMs = input.nowMs ?? Date.now();

    const filters: string[] = [];
    const filterValues: Array<string | number> = [];
    if (input.tiers && input.tiers.length > 0) {
      filters.push(`c.tier IN (${input.tiers.map(() => '?').join(', ')})`);
      filterValues.push(...input.tiers);
    }
    if (input.categories && input.categories.length > 0) {
      filters.push(`c.category IN (${input.categories.map(() => '?').join(', ')})`);
      filterValues.push(...input.categories);
    }
    const whereExtra = filters.length > 0 ? `AND ${filters.join(' AND ')}` : '';
    const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';

    const trimmedQuery = input.query.trim();
    if (!trimmedQuery) {
      const rows = db
        .prepare(
          `SELECT c.*
           FROM md_chunks AS c
           ${whereClause}
           ORDER BY c.recorded_at_ms DESC
           LIMIT ?`,
        )
        .all(...filterValues, limit) as StoredChunkRow[];

      return rows
        .map((row) => {
          const importance = row.tier === 'semantic' ? 4 : 3;
          const score = computeTierWeightedFallbackScore(importance, row.recorded_at_ms, nowMs, row.tier);
          return {
            recordId: row.chunk_id,
            tier: row.tier,
            category: row.category,
            content: row.content,
            importance,
            score,
            evidenceNote: `${row.rel_path} · ${row.heading_path}`,
            recordedAtMs: row.recorded_at_ms,
          };
        })
        .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs);
    }

    // 1. FTS5 BM25 retrieval leg.
    const queryTokens = extractSearchTokens(trimmedQuery);
    const runFts = (matchQuery: string): FtsChunkRow[] => db
      .prepare(
        `SELECT c.*, bm25(md_chunks_fts, 0.0, 2.0, 2.0, 1.5) AS bm25_rank
         FROM md_chunks_fts
         JOIN md_chunks AS c ON c.chunk_id = md_chunks_fts.chunk_id
         WHERE md_chunks_fts MATCH ?
           ${whereExtra}
         ORDER BY bm25_rank ASC
         LIMIT ?`,
      )
      .all(matchQuery, ...filterValues, Math.max(limit * 5, 40)) as FtsChunkRow[];

    let ftsRows: FtsChunkRow[] = [];
    const strictQuery = buildFtsQuery(queryTokens, 'AND');
    if (strictQuery) {
      ftsRows = runFts(strictQuery);
      if (ftsRows.length === 0) {
        const relaxedQuery = buildFtsQuery(queryTokens, 'OR');
        if (relaxedQuery && relaxedQuery !== strictQuery) {
          ftsRows = runFts(relaxedQuery);
        }
      }
    }

    const ftsRanked = ftsRows
      .map((row) => {
        const rawRelevance = Math.max(0, -row.bm25_rank);
        const bm25Score = rawRelevance > 0 ? rawRelevance / (1 + rawRelevance) : 0.35;
        const coverageScore = computeTokenCoverage(queryTokens, row.heading_path, row.content);
        const textScore = bm25Score * 0.55 + coverageScore * 0.45;
        const recencyScore = computeRecencyScore(row.recorded_at_ms, nowMs, row.tier);
        const ftsScore = row.tier === 'semantic'
          ? textScore * 0.82 + recencyScore * 0.18
          : textScore * 0.72 + recencyScore * 0.28;
        return { row, ftsScore };
      })
      .sort((left, right) => right.ftsScore - left.ftsScore || right.row.recorded_at_ms - left.row.recorded_at_ms);

    // 2. Optional dense-vector cosine similarity leg (gracefully skipped when unconfigured or offline).
    const embeddingProvider = resolveEmbeddingProvider();
    const minVectorCosine = resolveMinVectorCosine();
    let vectorRanked: Array<{ row: StoredChunkRow; cosine: number }> = [];
    if (embeddingProvider) {
      const queryVec = input.precomputedQueryVector !== undefined
        ? input.precomputedQueryVector
        : await embedQuery(trimmedQuery);
      if (Array.isArray(queryVec) && queryVec.length > 0) {
        const embeddedRows = db
          .prepare(
            `SELECT c.*
             FROM md_chunks AS c
             WHERE c.embedding_json IS NOT NULL
               AND c.embedding_model = ?
               ${whereExtra}`,
          )
          .all(embeddingProvider.modelId, ...filterValues) as StoredChunkRow[];

        vectorRanked = rankRowsByVectorCosine(
          embeddedRows,
          queryVec,
          minVectorCosine,
          Math.max(limit * 5, 40),
        );
      }
    }

    // Pure FTS5 path when vector leg is unavailable or produced no matches.
    if (vectorRanked.length === 0) {
      return ftsRanked.slice(0, limit).map(({ row, ftsScore }) => ({
        recordId: row.chunk_id,
        tier: row.tier,
        category: row.category,
        content: row.content,
        importance: row.tier === 'semantic' ? 4 : 3,
        score: Number(ftsScore.toFixed(4)),
        evidenceNote: `${row.rel_path} · ${row.heading_path}`,
        recordedAtMs: row.recorded_at_ms,
      }));
    }

    // 3. Hybrid Reciprocal Rank Fusion (RRF) combining BM25 ranks + vector cosine ranks.
    return fuseFtsAndVectorRrf({
      ftsRanked,
      vectorRanked,
      getId: (row) => row.chunk_id,
      getRecordedAtMs: (row) => row.recorded_at_ms,
      rrfWeight: 0.65,
      cosineWeight: 0.25,
      extraScore: (row) => computeRecencyScore(row.recorded_at_ms, nowMs, row.tier) * 0.15,
      limit,
    }).map(({ row, score }) => ({
      recordId: row.chunk_id,
      tier: row.tier,
      category: row.category,
      content: row.content,
      importance: row.tier === 'semantic' ? 4 : 3,
      score,
      evidenceNote: `${row.rel_path} · ${row.heading_path}`,
      recordedAtMs: row.recorded_at_ms,
    }));
  };

  const needsRebuild = async (projectPath: string): Promise<boolean> => {
    const dbPath = getBotWorkspaceIndexDbPath(normalizeKey(projectPath));
    // Missing `.bot/index.db` must trigger a single atomic temp-DB + rename rebuild of both
    // ledger records and workspace Markdown chunks instead of opening a half-populated DB.
    if (!fs.existsSync(dbPath)) {
      return true;
    }
    const { db } = getDb(projectPath);
    return readMetaValue(db, 'schema_version') !== WORKSPACE_INDEX_SCHEMA_VERSION;
  };

  const getAppliedOffset = async (projectPath: string): Promise<number> => {
    const { db } = getDb(projectPath);
    const raw = readMetaValue(db, 'ledger_applied_byte_offset');
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };

  const getReconciledMemorySha256 = async (projectPath: string): Promise<string | null> => {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const { db } = getDb(projectPath);
    const raw = readMetaValue(db, 'memory_md_reconciled_sha256')?.trim() || '';
    return raw || null;
  };

  const setReconciledMemorySha256 = async (projectPath: string, sha256: string): Promise<void> => {
    if (!isExistingDirectory(projectPath)) {
      return;
    }
    const trimmed = sha256.trim();
    if (!trimmed) {
      return;
    }
    const { db } = getDb(projectPath);
    setMetaValue(db, 'memory_md_reconciled_sha256', trimmed);
  };

  const getReconciledMemoryIds = async (projectPath: string): Promise<string[] | null> => {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const { db } = getDb(projectPath);
    const raw = readMetaValue(db, 'memory_md_reconciled_ids')?.trim() || '';
    if (!raw) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return null;
      }
      return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    } catch {
      console.warn('[BotWorkspaceIndex] Invalid reconciliation IDs, ignoring baseline IDs.');
      return null;
    }
  };

  const setReconciledMemoryIds = async (projectPath: string, recordIds: readonly string[]): Promise<void> => {
    if (!isExistingDirectory(projectPath)) {
      return;
    }
    const deduplicated = Array.from(
      new Set(recordIds.map((id) => id.trim()).filter(Boolean)),
    );
    const { db } = getDb(projectPath);
    setMetaValue(db, 'memory_md_reconciled_ids', JSON.stringify(deduplicated));
  };

  const getAppliedOp = async (
    projectPath: string,
    opId: string,
  ): Promise<BotMemoryLedgerRecord | null> => {
    const { db } = getDb(projectPath);
    const row = db
      .prepare('SELECT op_id, record_id, op, record_json, applied_at_ms FROM applied_ops WHERE op_id = ?')
      .get(opId) as {
        op_id: string;
        record_id: string;
        op: 'upsert' | 'invalidate';
        record_json: string | null;
        applied_at_ms: number;
      } | undefined;
    if (!row) {
      return null;
    }
    if (row.record_json) {
      try {
        return JSON.parse(row.record_json) as BotMemoryLedgerRecord;
      } catch {
        console.warn('[BotWorkspaceIndex] Invalid operation JSON, reconstructing record.');
        // Fall through to reconstructing from memory_records below if corrupt JSON.
      }
    }
    const stored = db
      .prepare('SELECT * FROM memory_records WHERE record_id = ?')
      .get(row.record_id) as StoredLedgerRecordRow | undefined;
    if (stored && row.op === 'upsert') {
      return {
        opId: row.op_id,
        recordId: stored.record_id,
        botId: stored.bot_id,
        op: 'upsert',
        tier: stored.tier,
        category: stored.category,
        content: stored.content,
        importance: stored.importance as 1 | 2 | 3 | 4 | 5,
        tags: parseTagsJson(stored.tags_json),
        ...(stored.source_session_id ? { sourceSessionId: stored.source_session_id } : {}),
        ...(stored.when_condition ? { whenCondition: stored.when_condition } : {}),
        ...(stored.evidence_note ? { evidenceNote: stored.evidence_note } : {}),
        ...(stored.source_type ? { sourceType: stored.source_type as BotMemoryLedgerRecord['sourceType'] } : {}),
        ...(stored.principal ? { principal: stored.principal } : {}),
        ...(stored.trust_level ? { trustLevel: stored.trust_level as BotMemoryLedgerRecord['trustLevel'] } : {}),
        ...(stored.supersedes_record_id ? { supersedesRecordId: stored.supersedes_record_id } : {}),
        recordedAtMs: stored.recorded_at_ms,
      };
    }
    return {
      opId: row.op_id,
      recordId: row.record_id,
      botId: stored?.bot_id ?? '',
      op: row.op,
      tier: 'episodic',
      category: 'observation',
      content: '',
      importance: 1,
      tags: [],
      ...(row.op === 'invalidate' ? { targetRecordId: row.record_id } : {}),
      recordedAtMs: row.applied_at_ms,
    };
  };

  const applyCommittedBatch = async (
    projectPath: string,
    records: BotMemoryLedgerRecord[],
    nextByteOffset: number,
  ): Promise<{ appliedCount: number; skippedDuplicateCount: number }> => {
    const { db } = getDb(projectPath);
    const embeddingProvider = resolveEmbeddingProvider();
    const upsertRecords = records.filter((record) => record.op === 'upsert');
    const embeddingByOpId = new Map<string, number[] | null>();
    let missingUpsertEmbedding = false;

    if (embeddingProvider && upsertRecords.length > 0) {
      const { vectors, embeddedCount } = await computeTextsEmbeddingsSafely(
        embeddingProvider,
        upsertRecords.map((record) => buildLedgerEmbeddingText(record)),
      );
      for (let i = 0; i < upsertRecords.length; i += 1) {
        embeddingByOpId.set(upsertRecords[i]!.opId, vectors[i] ?? null);
      }
      if (embeddedCount < upsertRecords.length) {
        missingUpsertEmbedding = true;
      }
    }

    return db.transaction(() => {
      let appliedCount = 0;
      let skippedDuplicateCount = 0;
      for (const record of records) {
        const embedding = record.op === 'upsert' ? (embeddingByOpId.get(record.opId) ?? null) : null;
        if (applyLedgerRecordInsideTx(db, record, embedding, embedding ? (embeddingProvider?.modelId ?? null) : null)) {
          appliedCount += 1;
        } else {
          skippedDuplicateCount += 1;
        }
      }
      if (missingUpsertEmbedding) {
        // Clear completion marker so the next recall backfills records whose embedding failed.
        setMetaValue(db, 'ledger_embedding_model', '');
      }
      setLedgerAppliedOffset(db, nextByteOffset);
      return { appliedCount, skippedDuplicateCount };
    })();
  };

  const recallLedger = async (input: WorkspaceMarkdownRecallInput): Promise<BotMemoryRecallHit[]> => {
    if (!isExistingDirectory(input.projectPath)) {
      return [];
    }
    const { db } = getDb(input.projectPath);
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 8)));
    const nowMs = input.nowMs ?? Date.now();
    const filters: string[] = ['r.invalidated = 0'];
    const filterValues: Array<string | number> = [];

    if (input.tiers && input.tiers.length > 0) {
      filters.push(`r.tier IN (${input.tiers.map(() => '?').join(', ')})`);
      filterValues.push(...input.tiers);
    }
    if (input.categories && input.categories.length > 0) {
      filters.push(`r.category IN (${input.categories.map(() => '?').join(', ')})`);
      filterValues.push(...input.categories);
    }

    const trimmedQuery = input.query.trim();
    if (!trimmedQuery) {
      const rows = db
        .prepare(
          `SELECT r.*
           FROM memory_records AS r
           WHERE ${filters.join(' AND ')}
           ORDER BY r.recorded_at_ms DESC
           LIMIT ?`,
        )
        .all(...filterValues, Math.max(limit * 4, 40)) as StoredLedgerRecordRow[];

      return rows
        .map((row) => ({
          recordId: row.record_id,
          tier: row.tier,
          category: row.category,
          content: row.content,
          importance: row.importance,
          score: computeTierWeightedFallbackScore(row.importance, row.recorded_at_ms, nowMs, row.tier),
          ...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
          ...(row.when_condition ? { whenCondition: row.when_condition } : {}),
          ...(row.evidence_note ? { evidenceNote: row.evidence_note } : {}),
          recordedAtMs: row.recorded_at_ms,
        }))
        .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
        .slice(0, limit);
    }

    const embeddingProvider = resolveEmbeddingProvider();
    const minVectorCosine = resolveMinVectorCosine();
    if (embeddingProvider && input.precomputedQueryVector !== null) {
      await ensureLedgerEmbeddingsSynced(db, embeddingProvider);
    }

    // 1. FTS5 BM25 retrieval leg (column weights match memory_fts).
    const runFtsSearch = (matchQuery: string): FtsLedgerMatchRow[] => db
      .prepare(
        `SELECT r.*, bm25(memory_fts, 0.0, 2.0, 2.5, 1.5, 1.0, 1.5) AS bm25_rank
         FROM memory_fts
         JOIN memory_records AS r ON r.record_id = memory_fts.record_id
         WHERE memory_fts MATCH ?
           AND ${filters.join(' AND ')}
         ORDER BY bm25_rank ASC
         LIMIT ?`,
      )
      .all(matchQuery, ...filterValues, Math.max(limit * 5, 50)) as FtsLedgerMatchRow[];

    const queryTokens = extractSearchTokens(trimmedQuery);
    const strictQuery = buildFtsQuery(queryTokens, 'AND');
    let matchedRows: FtsLedgerMatchRow[] = [];
    if (strictQuery) {
      matchedRows = runFtsSearch(strictQuery);
      if (matchedRows.length === 0) {
        const relaxedQuery = buildFtsQuery(queryTokens, 'OR');
        if (relaxedQuery && relaxedQuery !== strictQuery) {
          matchedRows = runFtsSearch(relaxedQuery);
        }
      }
    }

    const ftsRanked = matchedRows
      .map((row) => ({
        row,
        ftsScore: scoreLedgerFtsRow(row, queryTokens, nowMs),
      }))
      .sort((left, right) => right.ftsScore - left.ftsScore || right.row.recorded_at_ms - left.row.recorded_at_ms);

    // 2. Optional dense-vector cosine similarity leg over active ledger rows.
    let vectorRanked: Array<{ row: StoredLedgerRecordRow; cosine: number }> = [];
    if (embeddingProvider) {
      const queryVec = input.precomputedQueryVector !== undefined
        ? input.precomputedQueryVector
        : await embedQuery(trimmedQuery);
      if (Array.isArray(queryVec) && queryVec.length > 0) {
        const embeddedRows = db
          .prepare(
            `SELECT r.*
             FROM memory_records AS r
             WHERE ${filters.join(' AND ')}
               AND r.embedding_json IS NOT NULL
               AND r.embedding_model = ?`,
          )
          .all(...filterValues, embeddingProvider.modelId) as StoredLedgerRecordRow[];

        vectorRanked = rankRowsByVectorCosine(
          embeddedRows,
          queryVec,
          minVectorCosine,
          Math.max(limit * 5, 50),
        );
      }
    }

    // Pure FTS5 path when vector leg is unavailable or produced no matches.
    if (vectorRanked.length === 0) {
      return ftsRanked.slice(0, limit).map(({ row, ftsScore }) => ({
        recordId: row.record_id,
        tier: row.tier,
        category: row.category,
        content: row.content,
        importance: row.importance,
        score: ftsScore,
        ...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
        ...(row.when_condition ? { whenCondition: row.when_condition } : {}),
        ...(row.evidence_note ? { evidenceNote: row.evidence_note } : {}),
        recordedAtMs: row.recorded_at_ms,
      }));
    }

    // 3. Hybrid Reciprocal Rank Fusion (RRF) preserving ledger importance + recency.
    return fuseFtsAndVectorRrf({
      ftsRanked,
      vectorRanked,
      getId: (row) => row.record_id,
      getRecordedAtMs: (row) => row.recorded_at_ms,
      rrfWeight: 0.55,
      cosineWeight: 0.25,
      extraScore: (row) =>
        (row.importance / 5) * 0.12 + computeRecencyScore(row.recorded_at_ms, nowMs, row.tier) * 0.08,
      limit,
    }).map(({ row, score }) => ({
      recordId: row.record_id,
      tier: row.tier,
      category: row.category,
      content: row.content,
      importance: row.importance,
      score,
      ...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
      ...(row.when_condition ? { whenCondition: row.when_condition } : {}),
      ...(row.evidence_note ? { evidenceNote: row.evidence_note } : {}),
      recordedAtMs: row.recorded_at_ms,
    }));
  };

  const listLedgerRecords = async (
    projectPath: string,
    listOptions: WorkspaceLedgerListOptions = {},
  ): Promise<{ records: BotMemoryInspectRecord[]; total: number }> => {
    if (!isExistingDirectory(projectPath)) {
      return { records: [], total: 0 };
    }
    const { db } = getDb(projectPath);
    const limit = Math.max(1, Math.min(200, Math.floor(listOptions.limit ?? 50)));
    const offset = Math.max(0, Math.floor(listOptions.offset ?? 0));
    const trimmedQuery = listOptions.query?.trim() ?? '';

    const baseConditions: string[] = [];
    const baseValues: Array<string | number> = [];

    if (!listOptions.includeInvalidated) {
      baseConditions.push('r.invalidated = 0');
    }
    if (listOptions.tiers && listOptions.tiers.length > 0) {
      baseConditions.push(`r.tier IN (${listOptions.tiers.map(() => '?').join(', ')})`);
      baseValues.push(...listOptions.tiers);
    }
    if (listOptions.categories && listOptions.categories.length > 0) {
      baseConditions.push(`r.category IN (${listOptions.categories.map(() => '?').join(', ')})`);
      baseValues.push(...listOptions.categories);
    }

    if (trimmedQuery) {
      const queryTokens = extractSearchTokens(trimmedQuery);
      if (!listOptions.includeInvalidated && queryTokens.length > 0) {
        const runFtsList = (matchQuery: string): FtsLedgerMatchRow[] => db
          .prepare(
            `SELECT r.*, bm25(memory_fts, 0.0, 2.0, 2.5, 1.5, 1.0, 1.5) AS bm25_rank
             FROM memory_fts
             JOIN memory_records AS r ON r.record_id = memory_fts.record_id
             WHERE memory_fts MATCH ?
               AND ${baseConditions.join(' AND ')}
             ORDER BY bm25_rank ASC`,
          )
          .all(matchQuery, ...baseValues) as FtsLedgerMatchRow[];

        const strictQuery = buildFtsQuery(queryTokens, 'AND');
        let matchedRows = strictQuery ? runFtsList(strictQuery) : [];
        if (matchedRows.length === 0) {
          const relaxedQuery = buildFtsQuery(queryTokens, 'OR');
          if (relaxedQuery && relaxedQuery !== strictQuery) {
            matchedRows = runFtsList(relaxedQuery);
          }
        }

        const nowMs = Date.now();
        const ranked = matchedRows
          .map((row) => ({ row, score: scoreLedgerFtsRow(row, queryTokens, nowMs) }))
          .sort((left, right) => right.score - left.score || right.row.recorded_at_ms - left.row.recorded_at_ms);

        return {
          records: ranked.slice(offset, offset + limit).map((item) => mapInspectRow(item.row)),
          total: ranked.length,
        };
      }

      const escapedLike = trimmedQuery.replace(/[\\\\%_]/g, '\\$&').toLowerCase();
      const likePattern = `%${escapedLike}%`;
      const likeConditions = [
        ...baseConditions,
        `(lower(r.content) LIKE ? ESCAPE '\\' OR lower(r.tags_json) LIKE ? ESCAPE '\\' OR lower(COALESCE(r.when_condition, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(r.evidence_note, '')) LIKE ? ESCAPE '\\')`,
      ];
      const likeValues = [...baseValues, likePattern, likePattern, likePattern, likePattern];
      const whereClause = `WHERE ${likeConditions.join(' AND ')}`;
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS count FROM memory_records AS r ${whereClause}`)
        .get(...likeValues) as { count: number };
      const rows = db
        .prepare(
          `SELECT r.*
           FROM memory_records AS r
           ${whereClause}
           ORDER BY r.recorded_at_ms DESC, r.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...likeValues, limit, offset) as StoredLedgerRecordRow[];

      return {
        records: rows.map(mapInspectRow),
        total: totalRow.count,
      };
    }

    const whereClause = baseConditions.length > 0 ? `WHERE ${baseConditions.join(' AND ')}` : '';
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS count FROM memory_records AS r ${whereClause}`)
      .get(...baseValues) as { count: number };

    const rows = db
      .prepare(
        `SELECT r.*
         FROM memory_records AS r
         ${whereClause}
         ORDER BY r.recorded_at_ms DESC, r.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...baseValues, limit, offset) as StoredLedgerRecordRow[];

    return {
      records: rows.map(mapInspectRow),
      total: totalRow.count,
    };
  };

  const getInvalidatedRecordIds = async (
    projectPath: string,
    candidateIds: readonly string[],
  ): Promise<Set<string>> => {
    const out = new Set<string>();
    if (!isExistingDirectory(projectPath) || candidateIds.length === 0) {
      return out;
    }
    const cleaned = Array.from(
      new Set(candidateIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (cleaned.length === 0) {
      return out;
    }
    const { db } = getDb(projectPath);
    const chunkSize = 200;
    for (let start = 0; start < cleaned.length; start += chunkSize) {
      const slice = cleaned.slice(start, start + chunkSize);
      const placeholders = slice.map(() => '?').join(', ');
      const tombstoneRows = db
        .prepare(`SELECT record_id FROM invalidated_tombstones WHERE record_id IN (${placeholders})`)
        .all(...slice) as Array<{ record_id: string }>;
      for (const row of tombstoneRows) {
        out.add(row.record_id);
      }
      const recordRows = db
        .prepare(`SELECT record_id FROM memory_records WHERE invalidated = 1 AND record_id IN (${placeholders})`)
        .all(...slice) as Array<{ record_id: string }>;
      for (const row of recordRows) {
        out.add(row.record_id);
      }
    }
    return out;
  };

  const getRecordById = async (
    projectPath: string,
    recordId: string,
  ): Promise<BotMemoryInspectRecord | null> => {
    const { db } = getDb(projectPath);
    const row = db
      .prepare('SELECT * FROM memory_records WHERE record_id = ?')
      .get(recordId) as StoredLedgerRecordRow | undefined;
    return row ? mapInspectRow(row) : null;
  };

  return {
    needsRebuild,
    getAppliedOffset,
    getAppliedOp,
    getRecordById,
    getReconciledMemorySha256,
    setReconciledMemorySha256,
    getReconciledMemoryIds,
    setReconciledMemoryIds,
    getInvalidatedRecordIds,
    applyCommittedBatch,
    embedQuery,
    recallLedger,
    listLedgerRecords,
    syncWorkspace,
    rebuildWorkspace,
    recallWorkspace,
    close(projectPath?: string): void {
      if (projectPath) {
        closeOne(projectPath);
        return;
      }
      for (const key of Array.from(openDbs.keys())) {
        closeOne(key);
      }
    },
  };
}

/**
 * Creates an OpenAI-compatible HTTP Embedding provider (works with Ollama `/v1/embeddings`,
 * oMLX, OpenAI, or Gemini OpenAI-compatible endpoints).
 * Consumed by `createEnvEmbeddingProvider` and tests.
 */
export function createOpenAiCompatibleEmbeddingProvider(config: {
  endpointUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): BotEmbeddingProvider {
  const endpointUrl = config.endpointUrl.trim();
  const model = config.model.trim();
  const apiKey = config.apiKey?.trim() || '';
  const timeoutMs = config.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? fetch;

  return {
    modelId: model,
    async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
      if (texts.length === 0) {
        return [];
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      try {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
        };
        if (apiKey) {
          headers.authorization = `Bearer ${apiKey}`;
        }
        const response = await fetchImpl(endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model, input: texts }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Embedding HTTP ${response.status}`);
        }
        const body = (await response.json()) as {
          data?: Array<{ index?: number; embedding?: unknown }>;
        };
        if (!Array.isArray(body.data) || body.data.length !== texts.length) {
          throw new Error('Unexpected embedding response shape.');
        }
        const ordered = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        return ordered.map((item) => {
          if (!Array.isArray(item.embedding)) {
            throw new Error('Missing numeric embedding vector in response.');
          }
          return item.embedding.map((value) => Number(value));
        });
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Instantiates an embedding provider from process environment variables when configured
 * (`CLOUDCLI_BOT_EMBEDDING_URL` + `CLOUDCLI_BOT_EMBEDDING_MODEL`), otherwise returns `null`
 * so the workspace index runs in zero-config FTS5 mode.
 */
export function createEnvEmbeddingProvider(): BotEmbeddingProvider | null {
  const url = process.env.CLOUDCLI_BOT_EMBEDDING_URL?.trim();
  const model = process.env.CLOUDCLI_BOT_EMBEDDING_MODEL?.trim();
  if (!url || !model) {
    return null;
  }
  const apiKey = process.env.CLOUDCLI_BOT_EMBEDDING_API_KEY?.trim();
  const rawTimeout = Number(process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS?.trim());
  return createOpenAiCompatibleEmbeddingProvider({
    endpointUrl: url,
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
  });
}

/**
 * Creates a fail-open HTTP external memory provider bridge (e.g. Mem0 / OpenMemory / QMD bridge).
 * Expected endpoints:
 * - `POST <baseUrl>/recall` -> `{ hits: BotMemoryRecallHit[] }`
 * - `POST <baseUrl>/read` -> `BotExternalDocumentReadResult` (optional; `404`/`501` degrades to `null`)
 * - `POST <baseUrl>/retain` -> `2xx` (optional best-effort mirror; `404`/`501` ignored)
 * - `POST <baseUrl>/invalidate` -> `2xx` (optional best-effort mirror; `404`/`501` ignored)
 */
export function createExternalHttpMemoryProvider(config: {
  id?: string;
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): BotExternalMemoryProvider {
  const id = config.id?.trim() || 'external-http';
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '');
  const apiKey = config.apiKey?.trim() || '';
  const explicitRecallTimeoutMs = config.timeoutMs !== undefined
    && Number.isFinite(config.timeoutMs)
    && config.timeoutMs > 0
    ? Math.max(50, Math.round(config.timeoutMs))
    : undefined;
  const timeoutMs = explicitRecallTimeoutMs ?? DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? fetch;

  const postJson = async (pathname: string, payload: unknown, signal?: AbortSignal): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }
      return await fetchImpl(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    id,
    ...(explicitRecallTimeoutMs !== undefined ? { recallTimeoutMs: explicitRecallTimeoutMs } : {}),
    async recall(input, signal): Promise<BotMemoryRecallHit[]> {
      const response = await postJson('/recall', input, signal);
      if (!response.ok) {
        throw new Error(`External memory recall HTTP ${response.status}`);
      }
      const body = (await response.json()) as { hits?: unknown };
      if (!Array.isArray(body.hits)) {
        return [];
      }
      const normalized: BotMemoryRecallHit[] = [];
      for (const raw of body.hits) {
        if (!raw || typeof raw !== 'object') {
          continue;
        }
        const item = raw as Record<string, unknown>;
        const content = typeof item.content === 'string' ? item.content.trim() : '';
        if (!content) {
          continue;
        }
        const tier: BotMemoryTier = item.tier === 'episodic' ? 'episodic' : 'semantic';
        const category: BotMemoryCategory =
          item.category === 'observation'
          || item.category === 'experience'
          || item.category === 'decision'
          || item.category === 'preference'
            ? item.category
            : 'experience';
        normalized.push({
          recordId: typeof item.recordId === 'string' && item.recordId.trim()
            ? item.recordId.trim()
            : `ext:${id}:${randomUUID()}`,
          tier,
          category,
          content,
          importance: typeof item.importance === 'number' && Number.isFinite(item.importance)
            ? Math.max(1, Math.min(5, Math.round(item.importance)))
            : 3,
          score: typeof item.score === 'number' && Number.isFinite(item.score)
            ? Math.max(0, Math.min(1, item.score))
            : 0.5,
          ...(typeof item.evidenceNote === 'string' && item.evidenceNote.trim()
            ? { evidenceNote: item.evidenceNote.trim() }
            : { evidenceNote: `external:${id}` }),
          recordedAtMs: typeof item.recordedAtMs === 'number' && Number.isFinite(item.recordedAtMs)
            ? item.recordedAtMs
            : input.nowMs,
        });
      }
      return normalized.slice(0, input.limit);
    },

    async readDocument(input, signal): Promise<BotExternalDocumentReadResult | null> {
      const response = await postJson(
        '/read',
        {
          uri: input.uri,
          projectPath: input.projectPath,
          ...(input.fromLine !== undefined ? { fromLine: input.fromLine } : {}),
          ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
          ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        },
        signal,
      );
      if (response.status === 404 || response.status === 501) {
        // Bridges that only implement `/recall` return null cleanly.
        return null;
      }
      if (!response.ok) {
        throw new Error(`External memory read HTTP ${response.status}`);
      }
      const body = (await response.json()) as Record<string, unknown>;
      const raw = body.doc && typeof body.doc === 'object'
        ? (body.doc as Record<string, unknown>)
        : body;
      if (typeof raw.content !== 'string') {
        return null;
      }
      const uri = typeof raw.uri === 'string' && raw.uri.trim() ? raw.uri.trim() : input.uri;
      const fromLine = typeof raw.fromLine === 'number' && Number.isFinite(raw.fromLine)
        ? Math.max(1, Math.floor(raw.fromLine))
        : Math.max(1, Math.floor(input.fromLine ?? 1));
      const returnedLines = typeof raw.returnedLines === 'number' && Number.isFinite(raw.returnedLines)
        ? Math.max(0, Math.floor(raw.returnedLines))
        : raw.content.length > 0
          ? raw.content.split(/\r?\n/).length
          : 0;
      return {
        uri,
        ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
        content: raw.content,
        fromLine,
        returnedLines,
        truncated: Boolean(raw.truncated),
      };
    },

    async retain(input, signal): Promise<void> {
      const response = await postJson('/retain', input, signal);
      if (response.status === 404 || response.status === 501) {
        // Read-only external bridges that only expose `/recall` remain compatible.
        return;
      }
      if (!response.ok) {
        throw new Error(`External memory retain HTTP ${response.status}`);
      }
    },

    async invalidate(input, signal): Promise<void> {
      const response = await postJson('/invalidate', input, signal);
      if (response.status === 404 || response.status === 501) {
        // Lightweight external bridges that only expose `/recall` and `/retain` remain compatible.
        return;
      }
      if (!response.ok) {
        throw new Error(`External memory invalidate HTTP ${response.status}`);
      }
    },
  };
}

/**
 * Parsed environment configuration for the optional generic HTTP external memory bridge.
 * Single source of truth shared between provider construction and status reporting.
 * Consumed by `bot-memory-manager.service.ts` and `markdown-hybrid-index.service.ts`.
 */
export function readEnvExternalHttpMemoryConfig(): {
  baseUrl: string | null;
  timeoutMs: number;
  hasApiKey: boolean;
} {
  const baseUrl = process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_URL?.trim() || null;
  const rawTimeout = Number(process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(50, Math.round(rawTimeout))
    : DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS;
  const hasApiKey = Boolean(process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_API_KEY?.trim());
  return { baseUrl, timeoutMs, hasApiKey };
}

/**
 * Instantiates an optional external memory HTTP provider from `CLOUDCLI_BOT_EXTERNAL_MEMORY_URL`,
 * returning `null` when unconfigured.
 */
export function createEnvExternalMemoryProvider(): BotExternalMemoryProvider | null {
  const envCfg = readEnvExternalHttpMemoryConfig();
  if (!envCfg.baseUrl) {
    return null;
  }
  const apiKey = process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_API_KEY?.trim();
  return createExternalHttpMemoryProvider({
    baseUrl: envCfg.baseUrl,
    ...(apiKey ? { apiKey } : {}),
    timeoutMs: envCfg.timeoutMs,
  });
}
