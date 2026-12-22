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
  BotMemoryCategory,
  BotMemoryLedgerRecord,
  BotMemoryRecallHit,
  BotMemoryTier,
} from '@/shared/types.js';

import {
  getBotEpisodesDirPath,
  getBotMemoryFilePath,
} from './bot-workspace.store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_INDEX_SCHEMA_VERSION = '1';
const MAX_CHUNK_CHARS = 1200;
const RRF_K = 60;
const MIN_VECTOR_ONLY_COSINE = 0.25;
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
`;

/**
 * Pluggable text embedding provider used for hybrid FTS5 + vector RRF recall.
 * Works with local Ollama / oMLX or cloud OpenAI-compatible embedding endpoints.
 */
export type BotEmbeddingProvider = {
  readonly modelId: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
};

/**
 * Pluggable third-party memory backend contract (e.g. Mem0, OpenMemory, custom MCP/HTTP bridge).
 * Local Markdown files and ledger always remain the primary source of truth.
 */
export type BotExternalMemoryProvider = {
  readonly id: string;
  recall(
    input: {
      botId: string;
      projectPath: string | null;
      query: string;
      tiers?: BotMemoryTier[];
      categories?: BotMemoryCategory[];
      limit: number;
      nowMs: number;
    },
    signal?: AbortSignal,
  ): Promise<BotMemoryRecallHit[]>;
  retain?(
    input: {
      botId: string;
      projectPath: string | null;
      record: BotMemoryLedgerRecord;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  close?(botId?: string): void;
};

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

type WorkspaceMarkdownIndexSyncResult = {
  indexedFiles: number;
  removedFiles: number;
  totalChunks: number;
  embeddedChunks: number;
  rebuilt: boolean;
};

type WorkspaceMarkdownRecallInput = {
  projectPath: string;
  query: string;
  tiers?: BotMemoryTier[];
  categories?: BotMemoryCategory[];
  limit?: number;
  nowMs?: number;
};

export type BotWorkspaceMarkdownIndex = {
  syncWorkspace(projectPath: string): Promise<WorkspaceMarkdownIndexSyncResult>;
  rebuildWorkspace(projectPath: string): Promise<{ indexedFiles: number; totalChunks: number; embeddedChunks: number }>;
  recallWorkspace(input: WorkspaceMarkdownRecallInput): Promise<BotMemoryRecallHit[]>;
  close(projectPath?: string): void;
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
 * Consumed by `markdown-hybrid-index.service.ts` and tests.
 */
export function getBotKnowledgeDirPath(projectPath: string): string {
  return path.join(projectPath, BOT_META_DIR_NAME, KNOWLEDGE_DIR_NAME);
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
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
    return null;
  }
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
  if (normalizedRel === 'memory.md') {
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
  if (!isExistingDirectory(rootDir)) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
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
    try {
      const stat = fs.statSync(fullPath);
      out.push({
        absPath: fullPath,
        relPath: path.relative(baseProjectPath, fullPath).replace(/\\/g, '/'),
        mtimeMs: Math.floor(stat.mtimeMs),
      });
    } catch {
      // Skip transient vanished files.
    }
  }
}

function discoverWorkspaceMarkdownFiles(projectPath: string): DiscoveredMarkdownFile[] {
  const files: DiscoveredMarkdownFile[] = [];
  const memoryPath = getBotMemoryFilePath(projectPath);
  if (fs.existsSync(memoryPath)) {
    try {
      const stat = fs.statSync(memoryPath);
      if (stat.isFile()) {
        files.push({
          absPath: memoryPath,
          relPath: 'MEMORY.md',
          mtimeMs: Math.floor(stat.mtimeMs),
        });
      }
    } catch {
      // Ignore unreadable MEMORY.md.
    }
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
    } catch {
      // Fallback cleanly if WAL is unsupported.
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
  return db;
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

async function computeChunkEmbeddingsSafely(
  embeddingProvider: BotEmbeddingProvider | null | undefined,
  chunks: MarkdownChunk[],
): Promise<{ vectors: Array<number[] | null>; embeddedCount: number }> {
  if (!embeddingProvider || chunks.length === 0) {
    return { vectors: chunks.map(() => null), embeddedCount: 0 };
  }
  try {
    const inputs = chunks.map((chunk) => `${chunk.headingPath}\n${chunk.content}`);
    const result = await embeddingProvider.embed(inputs);
    if (!Array.isArray(result) || result.length !== chunks.length) {
      return { vectors: chunks.map(() => null), embeddedCount: 0 };
    }
    let embeddedCount = 0;
    const vectors = result.map((vec) => {
      if (Array.isArray(vec) && vec.length > 0 && vec.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        embeddedCount += 1;
        return vec;
      }
      return null;
    });
    return { vectors, embeddedCount };
  } catch (error) {
    console.warn('[BotWorkspaceIndex] Embedding batch failed; continuing with FTS5 fallback:', {
      model: embeddingProvider.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { vectors: chunks.map(() => null), embeddedCount: 0 };
  }
}

/**
 * Creates a workspace Markdown hybrid retrieval index backed by `<workspace>/.bot/index.db`.
 * Supports incremental mtime/SHA-256 sync, atomic full rebuild, CJK+Latin FTS5 BM25 recall,
 * and optional dense-vector RRF reranking.
 */
export function createWorkspaceMarkdownIndex(options: {
  embeddingProvider?: BotEmbeddingProvider | null;
} = {}): BotWorkspaceMarkdownIndex {
  const embeddingProvider = options.embeddingProvider ?? null;
  const openDbs = new Map<string, Database.Database>();

  const closeOne = (projectPath: string) => {
    const existing = openDbs.get(projectPath);
    if (existing) {
      try {
        existing.close();
      } catch {
        // Ignore close failures on already-closed handles.
      }
      openDbs.delete(projectPath);
    }
  };

  const getDb = (projectPath: string): { db: Database.Database; recreated: boolean } => {
    const dbPath = getBotWorkspaceIndexDbPath(projectPath);
    const existing = openDbs.get(projectPath);
    if (existing) {
      // If `.bot/index.db` was deleted externally while handle stayed cached, reopen cleanly.
      if (fs.existsSync(dbPath)) {
        return { db: existing, recreated: false };
      }
      closeOne(projectPath);
    }
    const existedOnDisk = fs.existsSync(dbPath);
    const db = openWorkspaceIndexDatabase(dbPath);
    openDbs.set(projectPath, db);
    return { db, recreated: !existedOnDisk };
  };

  const populateDatabaseFromWorkspace = async (
    db: Database.Database,
    projectPath: string,
    fullSync: boolean,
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
        && prev.mtime_ms === file.mtimeMs
        && Math.abs(Date.now() - file.mtimeMs) > 2_000
      ) {
        continue;
      }
      let raw = '';
      try {
        raw = fs.readFileSync(file.absPath, 'utf8');
      } catch {
        continue;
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
    const { vectors, embeddedCount } = await computeChunkEmbeddingsSafely(
      embeddingProvider,
      allChangedChunks,
    );

    const nowMs = Date.now();
    db.transaction(() => {
      for (const relPath of removedRelPaths) {
        removeFileChunksInsideTx(db, relPath);
      }

      let vecCursor = 0;
      for (const fileEntry of changedFiles) {
        const fileVectors = vectors.slice(vecCursor, vecCursor + fileEntry.chunks.length);
        vecCursor += fileEntry.chunks.length;
        insertFileChunksInsideTx(
          db,
          {
            relPath: fileEntry.relPath,
            mtimeMs: fileEntry.mtimeMs,
            sha256: fileEntry.sha256,
          },
          fileEntry.chunks,
          fileVectors,
          embeddingProvider ? embeddingProvider.modelId : null,
          nowMs,
        );
      }

      if (currentEmbedModel && (embeddedCount > 0 || allChangedChunks.length === 0)) {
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
  ): Promise<{ indexedFiles: number; totalChunks: number; embeddedChunks: number }> => {
    if (!isExistingDirectory(projectPath)) {
      return { indexedFiles: 0, totalChunks: 0, embeddedChunks: 0 };
    }

    closeOne(projectPath);
    const dbPath = getBotWorkspaceIndexDbPath(projectPath);
    const tempDbPath = `${dbPath}.${process.pid}.${randomUUID()}.rebuild`;
    let tempDb: Database.Database | null = null;

    try {
      tempDb = openWorkspaceIndexDatabase(tempDbPath, { wal: false });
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
      };
    } catch (error) {
      if (tempDb) {
        try {
          tempDb.close();
        } catch {
          // Ignore close error on failed rebuild.
        }
      }
      for (const leftover of [tempDbPath, `${tempDbPath}-wal`, `${tempDbPath}-shm`]) {
        if (fs.existsSync(leftover)) {
          try {
            fs.unlinkSync(leftover);
          } catch {
            // Best-effort temp cleanup.
          }
        }
      }
      throw error;
    }
  };

  const syncWorkspace = async (projectPath: string): Promise<WorkspaceMarkdownIndexSyncResult> => {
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

    const result = await populateDatabaseFromWorkspace(db, projectPath, recreated);
    return {
      ...result,
      rebuilt: recreated,
    };
  };

  const recallWorkspace = async (input: WorkspaceMarkdownRecallInput): Promise<BotMemoryRecallHit[]> => {
    if (!isExistingDirectory(input.projectPath)) {
      return [];
    }

    await syncWorkspace(input.projectPath);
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

      return rows.map((row) => ({
        recordId: row.chunk_id,
        tier: row.tier,
        category: row.category,
        content: row.content,
        importance: row.tier === 'semantic' ? 4 : 3,
        score: Number(computeRecencyScore(row.recorded_at_ms, nowMs, row.tier).toFixed(4)),
        evidenceNote: `${row.rel_path} · ${row.heading_path}`,
        recordedAtMs: row.recorded_at_ms,
      }));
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
    let vectorRanked: Array<{ row: StoredChunkRow; cosine: number }> = [];
    if (embeddingProvider) {
      try {
        const queryVectors = await embeddingProvider.embed([trimmedQuery]);
        const queryVec = queryVectors?.[0];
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

          vectorRanked = embeddedRows
            .map((row) => {
              const vec = parseEmbeddingJson(row.embedding_json);
              const cosine = vec ? computeCosineSimilarity(queryVec, vec) : 0;
              return { row, cosine };
            })
            .filter((item) => item.cosine >= MIN_VECTOR_ONLY_COSINE)
            .sort((left, right) => right.cosine - left.cosine || right.row.recorded_at_ms - left.row.recorded_at_ms)
            .slice(0, Math.max(limit * 5, 40));
        }
      } catch (error) {
        console.warn('[BotWorkspaceIndex] Query embedding failed; degrading to FTS5 only:', {
          model: embeddingProvider.modelId,
          error: error instanceof Error ? error.message : String(error),
        });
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
    const candidates = new Map<string, {
      row: StoredChunkRow;
      ftsRank?: number;
      vectorRank?: number;
      cosine?: number;
    }>();

    ftsRanked.forEach((entry, index) => {
      candidates.set(entry.row.chunk_id, {
        row: entry.row,
        ftsRank: index + 1,
      });
    });

    vectorRanked.forEach((entry, index) => {
      const existing = candidates.get(entry.row.chunk_id);
      if (existing) {
        existing.vectorRank = index + 1;
        existing.cosine = entry.cosine;
      } else {
        candidates.set(entry.row.chunk_id, {
          row: entry.row,
          vectorRank: index + 1,
          cosine: entry.cosine,
        });
      }
    });

    // Normalize RRF onto ~[0, 1] so workspace hybrid hits compare fairly with ledger FTS5 scores.
    const maxPossibleRrf = (1 / (RRF_K + 1)) * 2;
    return Array.from(candidates.values())
      .map((entry) => {
        const rrf = (entry.ftsRank ? 1 / (RRF_K + entry.ftsRank) : 0)
          + (entry.vectorRank ? 1 / (RRF_K + entry.vectorRank) : 0);
        const normalizedRrf = rrf / maxPossibleRrf;
        const cosineBonus = entry.cosine ? Math.max(0, entry.cosine) * 0.25 : 0;
        const recency = computeRecencyScore(entry.row.recorded_at_ms, nowMs, entry.row.tier);
        const fused = Math.min(1, normalizedRrf * 0.65 + cosineBonus + recency * 0.15);
        return {
          recordId: entry.row.chunk_id,
          tier: entry.row.tier,
          category: entry.row.category,
          content: entry.row.content,
          importance: entry.row.tier === 'semantic' ? 4 : 3,
          score: Number(fused.toFixed(4)),
          evidenceNote: `${entry.row.rel_path} · ${entry.row.heading_path}`,
          recordedAtMs: entry.row.recorded_at_ms,
        };
      })
      .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
      .slice(0, limit);
  };

  return {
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
  return createOpenAiCompatibleEmbeddingProvider({
    endpointUrl: url,
    model,
    ...(apiKey ? { apiKey } : {}),
  });
}

/**
 * Creates a fail-open HTTP external memory provider bridge (e.g. Mem0 / OpenMemory REST wrapper).
 * Expected endpoints:
 * - `POST <baseUrl>/recall` -> `{ hits: BotMemoryRecallHit[] }`
 * - `POST <baseUrl>/retain` -> `2xx` (optional best-effort mirror)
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
  const timeoutMs = config.timeoutMs ?? DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS;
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

    async retain(input, signal): Promise<void> {
      const response = await postJson('/retain', input, signal);
      if (!response.ok) {
        throw new Error(`External memory retain HTTP ${response.status}`);
      }
    },
  };
}

/**
 * Instantiates an optional external memory HTTP provider from `CLOUDCLI_BOT_EXTERNAL_MEMORY_URL`,
 * returning `null` when unconfigured.
 */
export function createEnvExternalMemoryProvider(): BotExternalMemoryProvider | null {
  const baseUrl = process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_URL?.trim();
  if (!baseUrl) {
    return null;
  }
  const apiKey = process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_API_KEY?.trim();
  const rawTimeout = Number(process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_TIMEOUT_MS);
  return createExternalHttpMemoryProvider({
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
  });
}
