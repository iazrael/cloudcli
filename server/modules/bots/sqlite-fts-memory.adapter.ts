import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import type {
  BotMemoryAdapter,
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryLedgerRecord,
  BotMemoryRecallHit,
  BotMemoryRecallInput,
  BotMemoryTier,
} from '@/shared/types.js';

import { getBotFtsDbPath, getBotFtsIndexDirPath } from './bot-storage-paths.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = '3';

const INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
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
  supersedes_record_id TEXT,
  invalidated INTEGER NOT NULL DEFAULT 0,
  invalidated_at_ms INTEGER,
  recorded_at_ms INTEGER NOT NULL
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

type StoredRecordRow = {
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
  supersedes_record_id: string | null;
  invalidated: number;
  invalidated_at_ms: number | null;
  recorded_at_ms: number;
};

type FtsMatchRow = StoredRecordRow & {
  bm25_rank: number;
};

const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const LATIN_OR_DIGIT_PATTERN = /[A-Za-z0-9_]+/g;

/**
 * Extracts normalized search tokens combining ASCII/numeric terms with CJK character
 * bigrams and trigrams so SQLite FTS5 `unicode61` accurately recalls both short 2-char
 * Chinese words and unspaced multi-character phrases with higher BM25 specificity.
 */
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

function buildIndexedSearchTokens(record: BotMemoryLedgerRecord): string {
  const combined = [
    record.content,
    record.tags.join(' '),
    record.whenCondition ?? '',
    record.evidenceNote ?? '',
  ].join(' ');
  return extractSearchTokens(combined).join(' ');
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

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function computeRecencyScore(recordedAtMs: number, nowMs: number, tier: BotMemoryTier): number {
  const ageDays = Math.max(0, (nowMs - recordedAtMs) / DAY_MS);
  const halfLifeDays = tier === 'semantic' ? 120 : 14;
  return Math.exp(-ageDays / halfLifeDays);
}

function computeTokenCoverage(queryTokens: readonly string[], row: StoredRecordRow): number {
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

function openIndexDatabase(dbPath: string, options: { wal?: boolean } = {}): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  if (options.wal !== false) {
    try {
      db.pragma('journal_mode = WAL');
    } catch {
      // Fallback to rollback journal if WAL is unsupported on the target filesystem.
    }
  } else {
    db.pragma('journal_mode = DELETE');
  }
  db.pragma('busy_timeout = 5000');
  db.exec(INDEX_SCHEMA_SQL);
  const appliedOpsCols = db.prepare('PRAGMA table_info(applied_ops)').all() as Array<{ name: string }>;
  if (!appliedOpsCols.some((col) => col.name === 'record_json')) {
    db.exec('ALTER TABLE applied_ops ADD COLUMN record_json TEXT');
  }
  // Preserve any existing older `schema_version` so `needsRebuild` triggers a
  // clean atomic rebuild from `ledger.jsonl` (fresh DBs receive `SCHEMA_VERSION`).
  db.prepare(
    `INSERT INTO memory_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO NOTHING`,
  ).run(SCHEMA_VERSION);
  db.prepare(
    `INSERT INTO memory_meta (key, value) VALUES ('applied_byte_offset', '0')
     ON CONFLICT(key) DO NOTHING`,
  ).run();
  return db;
}

function applyRecordInsideTransaction(
  db: Database.Database,
  record: BotMemoryLedgerRecord,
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

  const markInvalidated = (targetId: string, atMs: number) => {
    db.prepare(
      `INSERT INTO invalidated_tombstones (record_id, invalidated_at_ms)
       VALUES (?, ?)
       ON CONFLICT(record_id) DO NOTHING`,
    ).run(targetId, atMs);
    db.prepare(
      `UPDATE memory_records
       SET invalidated = 1, invalidated_at_ms = COALESCE(invalidated_at_ms, ?)
       WHERE record_id = ?`,
    ).run(atMs, targetId);
    db.prepare('DELETE FROM memory_fts WHERE record_id = ?').run(targetId);
  };

  if (record.op === 'invalidate') {
    const targetId = record.targetRecordId ?? record.recordId;
    markInvalidated(targetId, record.recordedAtMs);
    return true;
  }

  // Single-event atomic replacement: invalidate the superseded entry before inserting the new one.
  if (record.supersedesRecordId) {
    markInvalidated(record.supersedesRecordId, record.recordedAtMs);
  }

  const tombstone = db
    .prepare('SELECT invalidated_at_ms FROM invalidated_tombstones WHERE record_id = ?')
    .get(record.recordId) as { invalidated_at_ms: number } | undefined;

  const isInvalidated = tombstone !== undefined;
  const tagsJson = JSON.stringify(record.tags);

  db.prepare(
    `INSERT INTO memory_records (
       record_id, bot_id, tier, category, content, importance, tags_json,
       source_session_id, when_condition, evidence_note, supersedes_record_id,
       invalidated, invalidated_at_ms, recorded_at_ms
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(record_id) DO UPDATE SET
       tier = excluded.tier,
       category = excluded.category,
       content = excluded.content,
       importance = excluded.importance,
       tags_json = excluded.tags_json,
       source_session_id = excluded.source_session_id,
       when_condition = excluded.when_condition,
       evidence_note = excluded.evidence_note,
       supersedes_record_id = excluded.supersedes_record_id,
       invalidated = CASE WHEN memory_records.invalidated = 1 OR excluded.invalidated = 1 THEN 1 ELSE 0 END,
       invalidated_at_ms = COALESCE(memory_records.invalidated_at_ms, excluded.invalidated_at_ms),
       recorded_at_ms = excluded.recorded_at_ms`,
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
    record.supersedesRecordId ?? null,
    isInvalidated ? 1 : 0,
    tombstone?.invalidated_at_ms ?? null,
    record.recordedAtMs,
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
      buildIndexedSearchTokens(record),
    );
  }

  return true;
}

function setAppliedOffset(db: Database.Database, offset: number): void {
  db.prepare(
    `INSERT INTO memory_meta (key, value) VALUES ('applied_byte_offset', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(Math.max(0, Math.floor(offset))));
}

function mapInspectRow(row: StoredRecordRow): BotMemoryInspectRecord {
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
    ...(row.supersedes_record_id ? { supersedesRecordId: row.supersedes_record_id } : {}),
    invalidated: row.invalidated === 1,
    ...(row.invalidated_at_ms !== null ? { invalidatedAtMs: row.invalidated_at_ms } : {}),
    recordedAtMs: row.recorded_at_ms,
  };
}

/**
 * Creates an in-process SQLite FTS5 `BotMemoryAdapter` backed by
 * `~/.cloudcli/bots/<botId>/index-fts/memory.db`.
 *
 * Maintains `applied_byte_offset`, `applied_ops`, and persistent `invalidated_tombstones`
 * so crash recovery and atomic `rename` rebuilds never resurrect invalidated memories.
 * Consumed by `bot-memory-manager.service.ts` and `server/modules/bots/tests/`.
 */
export function createSqliteFtsMemoryAdapter(options: { baseDir?: string } = {}): BotMemoryAdapter {
  const connections = new Map<string, Database.Database>();

  const getDb = (botId: string): Database.Database => {
    const dbPath = getBotFtsDbPath(botId, options.baseDir);
    const cached = connections.get(dbPath);
    if (cached && cached.open) {
      return cached;
    }
    const db = openIndexDatabase(dbPath, { wal: true });
    connections.set(dbPath, db);
    return db;
  };

  const closeConnectionForBot = (botId?: string): void => {
    if (botId) {
      const dbPath = getBotFtsDbPath(botId, options.baseDir);
      const cached = connections.get(dbPath);
      if (cached) {
        if (cached.open) {
          cached.close();
        }
        connections.delete(dbPath);
      }
      return;
    }
    for (const [dbPath, db] of connections.entries()) {
      if (db.open) {
        db.close();
      }
      connections.delete(dbPath);
    }
  };

  return {
    driver: 'sqlite-fts',

    async needsRebuild(botId: string): Promise<boolean> {
      const dbPath = getBotFtsDbPath(botId, options.baseDir);
      if (!fs.existsSync(dbPath)) {
        return false;
      }
      const db = getDb(botId);
      const row = db
        .prepare("SELECT value FROM memory_meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      return row?.value !== SCHEMA_VERSION;
    },

    async getAppliedOffset(botId: string): Promise<number> {
      const db = getDb(botId);
      const row = db
        .prepare("SELECT value FROM memory_meta WHERE key = 'applied_byte_offset'")
        .get() as { value: string } | undefined;
      const parsed = row ? Number.parseInt(row.value, 10) : 0;
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    },

    async getAppliedOp(botId: string, opId: string): Promise<BotMemoryLedgerRecord | null> {
      const db = getDb(botId);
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
          // Fall through to reconstructing from memory_records below if legacy/corrupt JSON.
        }
      }

      // Legacy fallback for pre-v2 index rows lacking `record_json`.
      const stored = db
        .prepare('SELECT * FROM memory_records WHERE record_id = ?')
        .get(row.record_id) as StoredRecordRow | undefined;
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
          ...(stored.supersedes_record_id ? { supersedesRecordId: stored.supersedes_record_id } : {}),
          recordedAtMs: stored.recorded_at_ms,
        };
      }

      return {
        opId: row.op_id,
        recordId: row.record_id,
        botId,
        op: row.op,
        tier: 'episodic',
        category: 'observation',
        content: '',
        importance: 1,
        tags: [],
        ...(row.op === 'invalidate' ? { targetRecordId: row.record_id } : {}),
        recordedAtMs: row.applied_at_ms,
      };
    },

    async applyCommittedBatch(
      botId: string,
      records: BotMemoryLedgerRecord[],
      nextByteOffset: number,
    ): Promise<{ appliedCount: number; skippedDuplicateCount: number }> {
      const db = getDb(botId);
      return db.transaction(() => {
        let appliedCount = 0;
        let skippedDuplicateCount = 0;

        for (const record of records) {
          if (applyRecordInsideTransaction(db, record)) {
            appliedCount += 1;
          } else {
            skippedDuplicateCount += 1;
          }
        }

        setAppliedOffset(db, nextByteOffset);
        return { appliedCount, skippedDuplicateCount };
      })();
    },

    async recall(input: BotMemoryRecallInput): Promise<BotMemoryRecallHit[]> {
      const db = getDb(input.botId);
      const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 8)));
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
          .all(...filterValues, Math.max(limit * 4, 40)) as StoredRecordRow[];

        return rows
          .map((row) => {
            const importanceScore = row.importance / 5;
            const recencyScore = computeRecencyScore(row.recorded_at_ms, input.nowMs, row.tier);
            const score = row.tier === 'semantic'
              ? Number((importanceScore * 0.68 + recencyScore * 0.32).toFixed(4))
              : Number((importanceScore * 0.45 + recencyScore * 0.55).toFixed(4));
            return {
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
            };
          })
          .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
          .slice(0, limit);
      }

      // Column weights match memory_fts: record_id(0), content(2.0), tags(2.5),
      // when_condition(1.5), evidence_note(1.0), search_tokens(1.5).
      const runFtsSearch = (matchQuery: string): FtsMatchRow[] => db
        .prepare(
          `SELECT r.*, bm25(memory_fts, 0.0, 2.0, 2.5, 1.5, 1.0, 1.5) AS bm25_rank
           FROM memory_fts
           JOIN memory_records AS r ON r.record_id = memory_fts.record_id
           WHERE memory_fts MATCH ?
             AND ${filters.join(' AND ')}
           ORDER BY bm25_rank ASC
           LIMIT ?`,
        )
        .all(matchQuery, ...filterValues, Math.max(limit * 5, 50)) as FtsMatchRow[];

      const queryTokens = extractSearchTokens(trimmedQuery);
      const strictQuery = buildFtsQuery(queryTokens, 'AND');
      if (!strictQuery) {
        return [];
      }

      let matchedRows = runFtsSearch(strictQuery);
      if (matchedRows.length === 0) {
        const relaxedQuery = buildFtsQuery(queryTokens, 'OR');
        if (relaxedQuery && relaxedQuery !== strictQuery) {
          matchedRows = runFtsSearch(relaxedQuery);
        }
      }

      return matchedRows
        .map((row) => {
          // SQLite FTS5 bm25() returns negative scores (more negative = stronger relevance).
          const rawRelevance = Math.max(0, -row.bm25_rank);
          const bm25Score = rawRelevance > 0 ? rawRelevance / (1 + rawRelevance) : 0.35;
          const coverageScore = computeTokenCoverage(queryTokens, row);
          const textScore = bm25Score * 0.55 + coverageScore * 0.45;
          const importanceScore = row.importance / 5;
          const recencyScore = computeRecencyScore(row.recorded_at_ms, input.nowMs, row.tier);
          const score = row.tier === 'semantic'
            ? Number((textScore * 0.60 + importanceScore * 0.28 + recencyScore * 0.12).toFixed(4))
            : Number((textScore * 0.58 + importanceScore * 0.18 + recencyScore * 0.24).toFixed(4));
          return {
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
          };
        })
        .sort((left, right) => right.score - left.score || right.recordedAtMs - left.recordedAtMs)
        .slice(0, limit);
    },

    async listRecords(
      botId: string,
      listOptions: {
        query?: string;
        includeInvalidated?: boolean;
        tiers?: BotMemoryTier[];
        categories?: BotMemoryCategory[];
        limit?: number;
        offset?: number;
      } = {},
    ): Promise<{ records: BotMemoryInspectRecord[]; total: number }> {
      const db = getDb(botId);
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
        // Active-only queries leverage FTS5 BM25 + coverage ordering when tokens are available;
        // queries including invalidated records (or punctuation-only input) use escaped LIKE
        // against memory_records so invalidated rows stay searchable for human audit.
        const queryTokens = extractSearchTokens(trimmedQuery);
        if (!listOptions.includeInvalidated && queryTokens.length > 0) {
          const runFtsList = (matchQuery: string): FtsMatchRow[] => db
            .prepare(
              `SELECT r.*, bm25(memory_fts, 0.0, 2.0, 2.5, 1.5, 1.0, 1.5) AS bm25_rank
               FROM memory_fts
               JOIN memory_records AS r ON r.record_id = memory_fts.record_id
               WHERE memory_fts MATCH ?
                 AND ${baseConditions.join(' AND ')}
               ORDER BY bm25_rank ASC`,
            )
            .all(matchQuery, ...baseValues) as FtsMatchRow[];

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
            .map((row) => {
              const rawRelevance = Math.max(0, -row.bm25_rank);
              const bm25Score = rawRelevance > 0 ? rawRelevance / (1 + rawRelevance) : 0.35;
              const coverageScore = computeTokenCoverage(queryTokens, row);
              const textScore = bm25Score * 0.55 + coverageScore * 0.45;
              const importanceScore = row.importance / 5;
              const recencyScore = computeRecencyScore(row.recorded_at_ms, nowMs, row.tier);
              const score = row.tier === 'semantic'
                ? textScore * 0.60 + importanceScore * 0.28 + recencyScore * 0.12
                : textScore * 0.58 + importanceScore * 0.18 + recencyScore * 0.24;
              return { row, score };
            })
            .sort((left, right) => right.score - left.score || right.row.recorded_at_ms - left.row.recorded_at_ms);

          return {
            records: ranked.slice(offset, offset + limit).map((item) => mapInspectRow(item.row)),
            total: ranked.length,
          };
        }

        const escapedLike = trimmedQuery.replace(/[\\%_]/g, '\\$&').toLowerCase();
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
          .all(...likeValues, limit, offset) as StoredRecordRow[];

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
        .all(...baseValues, limit, offset) as StoredRecordRow[];

      return {
        records: rows.map(mapInspectRow),
        total: totalRow.count,
      };
    },

    async rebuildFromLedger(
      botId: string,
      records: AsyncIterable<BotMemoryLedgerRecord>,
      finalByteOffset: number,
    ): Promise<{ indexedCount: number }> {
      const indexDir = getBotFtsIndexDirPath(botId, options.baseDir);
      const dbPath = getBotFtsDbPath(botId, options.baseDir);
      fs.mkdirSync(indexDir, { recursive: true });

      const tmpPath = path.join(indexDir, `memory.db.tmp.${randomUUID()}`);
      const buffered: BotMemoryLedgerRecord[] = [];
      for await (const record of records) {
        buffered.push(record);
      }

      // Build the replacement database cleanly in rollback-journal mode so the
      // file is self-contained before atomic rename (no stray -wal/-shm sidecars).
      let tmpDb: Database.Database | null = null;
      let indexedCount = 0;
      try {
        tmpDb = openIndexDatabase(tmpPath, { wal: false });
        indexedCount = tmpDb.transaction(() => {
          for (const record of buffered) {
            applyRecordInsideTransaction(tmpDb!, record);
          }
          setAppliedOffset(tmpDb!, finalByteOffset);
          const activeRow = tmpDb!
            .prepare('SELECT COUNT(*) AS count FROM memory_records WHERE invalidated = 0')
            .get() as { count: number };
          return activeRow.count;
        })();
        tmpDb.close();
        tmpDb = null;

        closeConnectionForBot(botId);
        for (const suffix of ['-wal', '-shm']) {
          fs.rmSync(`${dbPath}${suffix}`, { force: true });
        }
        fs.renameSync(tmpPath, dbPath);
        return { indexedCount };
      } catch (error) {
        if (tmpDb && tmpDb.open) {
          tmpDb.close();
        }
        fs.rmSync(tmpPath, { force: true });
        throw error;
      }
    },

    close(botId?: string): void {
      closeConnectionForBot(botId);
    },
  };
}
