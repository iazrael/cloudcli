/**
 * Antigravity Real Context Window Tests
 *
 * Covers:
 * 1. Protobuf extraction of `max_context_tokens` (path `1.9.10.4`) including
 *    10-byte 64-bit negative sentinel varints (`1.9.2 = -1`) and skipped fields.
 * 2. Native SQLite `conversations/<id>.db` lookup across primary and retired
 *    ACP roots, lookback past non-chat rows, and corrupt/missing DB tolerance.
 * 3. `AntigravitySessionsProvider.fetchHistory` and `getTokenUsage` overriding
 *    stale `1048576` snapshots, preserving modern near-threshold snapshots,
 *    and populating `total` on transcript fallback.
 * 4. `AntigravityRuntimeProvider` print and ACP paths (Turn 1 DB commit, Turn 2
 *    same-model live reading, Turn 3 mid-session model switch).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import type { NormalizedMessage, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

import {
  extractAntigravityMaxContextTokens,
  readAntigravityConversationContextWindow,
} from '../list/antigravity/antigravity-context-window.js';
import {
  AntigravityRuntimeProvider,
  closeAntigravityAcpSessions,
} from '../list/antigravity/antigravity-runtime.provider.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';

//----------------- PROTOBUF FIXTURE BUILDERS ------------

function encodeVarint64(value: bigint): Buffer {
  let remaining = value < 0n ? (1n << 64n) + value : value;
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return Buffer.from(bytes);
}

function pbVarint(fieldNumber: number, value: number | bigint): Buffer {
  const tag = encodeVarint64(BigInt(fieldNumber) << 3n);
  return Buffer.concat([tag, encodeVarint64(BigInt(value))]);
}

function pbBytes(fieldNumber: number, payload: Buffer): Buffer {
  const tag = encodeVarint64((BigInt(fieldNumber) << 3n) | 2n);
  return Buffer.concat([tag, encodeVarint64(BigInt(payload.length)), payload]);
}

function pbFixed64(fieldNumber: number): Buffer {
  const tag = encodeVarint64((BigInt(fieldNumber) << 3n) | 1n);
  return Buffer.concat([tag, Buffer.alloc(8, 0x11)]);
}

function pbFixed32(fieldNumber: number): Buffer {
  const tag = encodeVarint64((BigInt(fieldNumber) << 3n) | 5n);
  return Buffer.concat([tag, Buffer.alloc(4, 0x22)]);
}

/** Builds a realistic `gen_metadata.data` blob matching agy 1.5.26's layout. */
function buildGenMetadataBlob(maxContextTokens: number, estimatedUsed = 12345): Buffer {
  const contextWindowMetadata = Buffer.concat([
    pbVarint(1, estimatedUsed),
    pbBytes(3, Buffer.from('token-breakdown-payload')),
    pbVarint(4, maxContextTokens),
  ]);
  const chatStartMetadata = Buffer.concat([
    // Real agy writes field 2 = -1 as a 10-byte 64-bit two's-complement varint
    // right before field 10 (ContextWindowMetadata).
    pbVarint(2, -1n),
    pbFixed64(7),
    pbFixed32(8),
    pbBytes(10, contextWindowMetadata),
  ]);
  const chatModelMetadata = Buffer.concat([
    pbBytes(1, Buffer.from('<identity>Antigravity</identity>')),
    pbBytes(2, Buffer.alloc(1024, 0x61)),
    pbBytes(9, chatStartMetadata),
    pbBytes(19, Buffer.from('gemini-4-neon')),
  ]);
  return Buffer.concat([
    pbBytes(2, Buffer.from([0x01])),
    pbBytes(1, chatModelMetadata),
  ]);
}

function writeConversationDb(dbPath: string, rows: Array<{ idx: number; data: Buffer }>): void {
  fsSync.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)');
    const insert = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
    for (const row of rows) {
      insert.run(row.idx, row.data, row.data.length);
    }
  } finally {
    db.close();
  }
}

function withEnv(updates: Record<string, string | undefined>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

//----------------- PROTOBUF & SQLITE TESTS ------------

test('extractAntigravityMaxContextTokens parses 1.9.10.4 past 64-bit negative sentinels and skipped fields', () => {
  assert.equal(extractAntigravityMaxContextTokens(buildGenMetadataBlob(512_000)), 512_000);
  assert.equal(extractAntigravityMaxContextTokens(buildGenMetadataBlob(256_000)), 256_000);
  assert.equal(extractAntigravityMaxContextTokens(buildGenMetadataBlob(840_000)), 840_000);
});

test('extractAntigravityMaxContextTokens degrades to null on empty, missing, zero, or malformed blobs', () => {
  assert.equal(extractAntigravityMaxContextTokens(Buffer.alloc(0)), null);
  assert.equal(extractAntigravityMaxContextTokens(pbBytes(2, Buffer.from('non-chat'))), null);
  assert.equal(extractAntigravityMaxContextTokens(buildGenMetadataBlob(0)), null);
  // Truncated varint inside length-delimited field
  assert.equal(extractAntigravityMaxContextTokens(Buffer.from([0x0a, 0x80, 0x80])), null);
  // Invalid wire type 6
  assert.equal(extractAntigravityMaxContextTokens(Buffer.from([0x0e, 0x01])), null);
});

test('readAntigravityConversationContextWindow reads latest chat row across primary and retired roots', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-db-'));
  const restoreEnv = withEnv({ CLOUDCLI_ANTIGRAVITY_DATA_DIR: dataDir });

  try {
    // Primary root: latest row is non-chat (no field 1), lookback finds idx=1 (512K)
    writeConversationDb(path.join(dataDir, 'conversations', 'conv-primary.db'), [
      { idx: 0, data: buildGenMetadataBlob(256_000) },
      { idx: 1, data: buildGenMetadataBlob(512_000) },
      { idx: 2, data: pbBytes(3, Buffer.from('auxiliary-non-chat')) },
    ]);
    assert.deepEqual(
      readAntigravityConversationContextWindow('conv-primary'),
      { maxContextTokens: 512_000, latestGenIdx: 1 },
    );

    // Retired managed ACP root fallback
    writeConversationDb(path.join(dataDir, 'cloudcli-acp', 'conversations', 'conv-retired.db'), [
      { idx: 4, data: buildGenMetadataBlob(840_000) },
    ]);
    assert.deepEqual(
      readAntigravityConversationContextWindow('conv-retired'),
      { maxContextTokens: 840_000, latestGenIdx: 4 },
    );

    // Missing DB, empty table, and unsafe traversal ids all return null cleanly
    assert.equal(readAntigravityConversationContextWindow('does-not-exist'), null);
    assert.equal(readAntigravityConversationContextWindow('../escape'), null);
    assert.equal(readAntigravityConversationContextWindow(''), null);

    const emptyDb = path.join(dataDir, 'conversations', 'conv-empty.db');
    writeConversationDb(emptyDb, []);
    assert.equal(readAntigravityConversationContextWindow('conv-empty'), null);
  } finally {
    restoreEnv();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

//----------------- SESSIONS HISTORY & /COST TESTS ------------

test('AntigravitySessionsProvider overrides stale 1048576 snapshots and fills transcript total from conversations DB', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-sess-'));
  const restoreEnv = withEnv({ CLOUDCLI_ANTIGRAVITY_DATA_DIR: dataDir });

  try {
    const brainDir = path.join(dataDir, 'brain', 'conv-gemini');
    const transcriptPath = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fs.writeFile(transcriptPath, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'hello',
        usage: { input_tokens: 12_000, output_tokens: 400, total_tokens: 12_400 },
      }),
    ].join('\n'));
    writeConversationDb(path.join(dataDir, 'conversations', 'conv-gemini.db'), [
      { idx: 0, data: buildGenMetadataBlob(512_000) },
    ]);

    const sessions = new AntigravitySessionsProvider();

    // 1. Without token_usage.json: transcript fallback still receives real 512K window
    const fromTranscript = await sessions.getTokenUsage({
      appSessionId: 'app-1',
      nativeSessionId: 'conv-gemini',
      jsonlPath: null,
      projectPath: null,
    });
    assert.equal(fromTranscript.used, 12_400);
    assert.equal(fromTranscript.total, 512_000);

    // 2. With stale token_usage.json carrying hardcoded 1048576: both fetchHistory and getTokenUsage override to 512K
    await fs.writeFile(
      path.join(brainDir, 'token_usage.json'),
      JSON.stringify({
        used: 117_205,
        total: 1_048_576,
        inputTokens: 0,
        outputTokens: 0,
        breakdown: { input: 0, output: 0 },
        cumulative: { used: 300_000, inputTokens: 50_000, outputTokens: 5_000 },
      }),
    );
    const history = await sessions.fetchHistory('app-1', { providerSessionId: 'conv-gemini' });
    assert.equal((history.tokenUsage as { total?: number })?.total, 512_000);

    const fromSnapshot = await sessions.getTokenUsage({
      appSessionId: 'app-1',
      nativeSessionId: 'conv-gemini',
      jsonlPath: null,
      projectPath: null,
    });
    assert.equal(fromSnapshot.used, 117_205);
    assert.equal(fromSnapshot.total, 512_000);

    // 3. Modern snapshot slightly past the 512K compaction threshold (e.g. 515,431)
    // carries `cumulative` and must NOT be discarded as a legacy turn-sum overflow.
    await fs.writeFile(
      path.join(brainDir, 'token_usage.json'),
      JSON.stringify({
        used: 515_431,
        total: 512_000,
        inputTokens: 0,
        outputTokens: 0,
        breakdown: { input: 0, output: 0 },
        cumulative: { used: 900_000, inputTokens: 100_000, outputTokens: 8_000 },
      }),
    );
    const nearCompaction = await sessions.getTokenUsage({
      appSessionId: 'app-1',
      nativeSessionId: 'conv-gemini',
      jsonlPath: null,
      projectPath: null,
    });
    assert.equal(nearCompaction.used, 515_431);
    assert.equal(nearCompaction.total, 512_000);
  } finally {
    restoreEnv();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

//----------------- RUNTIME (PRINT + ACP) TESTS ------------

const sharedStubDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-shared-stub-'));
const sharedStubPath = path.join(sharedStubDir, 'agy');
const betterSqlitePath = createRequire(import.meta.url).resolve('better-sqlite3');
fsSync.writeFileSync(
  sharedStubPath,
  `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const Database = require(${JSON.stringify(betterSqlitePath)});

if (process.argv[2] !== 'acp') {
  const sid = process.env.AGY_PRINT_CONV_ID;
  console.log(JSON.stringify({ event: 'init', conversation_id: sid, init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, type: 'PLANNER_RESPONSE', content: 'ok', usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 } } }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 } } }));
  process.exit(0);
}

const dbPath = process.env.AGY_TEST_DB_PATH;
const convId = process.env.AGY_TEST_CONV_ID;
const blobGemini = Buffer.from(process.env.AGY_TEST_BLOB_GEMINI, 'hex');
const blobClaude = Buffer.from(process.env.AGY_TEST_BLOB_CLAUDE, 'hex');

let currentModel = 'gemini-4-neon-high';
let genIdx = 0;

function writeRow(blob) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)');
    db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(genIdx, blob, blob.length);
    genIdx += 1;
  } finally {
    db.close();
  }
}

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    if (frame.method === 'initialize') {
      send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
    } else if (frame.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: frame.id,
        result: {
          sessionId: convId,
          modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
          models: {
            currentModelId: currentModel,
            availableModels: [
              { modelId: 'gemini-4-neon-high' },
              { modelId: 'claude-sonnet-5-5-high' },
            ],
          },
        },
      });
    } else if (frame.method === 'session/set_mode') {
      send({ jsonrpc: '2.0', id: frame.id, result: {} });
    } else if (frame.method === 'session/set_model') {
      currentModel = frame.params.modelId;
      send({ jsonrpc: '2.0', id: frame.id, result: {} });
    } else if (frame.method === 'session/prompt') {
      const isClaude = currentModel.startsWith('claude-');
      const catalogCeiling = isClaude ? 1000000 : 1048576;
      const used = 12000 + genIdx * 2000;
      // Mirror live agy: usage_update arrives BEFORE gen_metadata commits for this call.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: convId, update: { sessionUpdate: 'usage_update', used, size: catalogCeiling } },
      });
      // Commit gen_metadata right before prompt resolves (as measured on agy 1.5.26).
      setTimeout(() => {
        writeRow(isClaude ? blobClaude : blobGemini);
        send({
          jsonrpc: '2.0',
          id: frame.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: used - 20, outputTokens: 20, totalTokens: used } },
        });
      }, 30);
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`,
  { mode: 0o755 },
);
process.env.CLOUDCLI_ANTIGRAVITY_PATH = sharedStubPath;
test.after(async () => {
  await closeAntigravityAcpSessions();
  await fs.rm(sharedStubDir, { recursive: true, force: true });
});

const createWriter = (): { messages: NormalizedMessage[]; writer: ProviderRuntimeWriter } => {
  const messages: NormalizedMessage[] = [];
  return {
    messages,
    writer: {
      send: (message) => { messages.push(message as NormalizedMessage); },
      setSessionId: () => {},
    },
  };
};

const createContext = (): ProviderRuntimeContext => ({
  normalizeMessage: () => [],
  isProviderInstalled: async () => true,
  getProviderModels: async () => ({
    OPTIONS: [
      {
        value: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        effort: {
          default: 'high',
          values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          encoding: 'model-suffix',
        },
      },
      {
        value: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        effort: {
          default: 'high',
          values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          encoding: 'model-suffix',
        },
      },
    ],
    DEFAULT: 'gemini-4-neon',
  }),
  resolveProviderSessionId: () => null,
  resolveResumeModel: async () => undefined,
});

test('AntigravityRuntimeProvider print path uses real DB context window (and 0 when absent, never 1048576)', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-print-'));

  const restoreEnv = withEnv({
    CLOUDCLI_ANTIGRAVITY_ACP: '0',
    CLOUDCLI_ANTIGRAVITY_DATA_DIR: dataDir,
    AGY_PRINT_CONV_ID: 'print-conv-with-db',
  });

  try {
    writeConversationDb(path.join(dataDir, 'conversations', 'print-conv-with-db.db'), [
      { idx: 0, data: buildGenMetadataBlob(512_000) },
    ]);
    await fs.mkdir(path.join(dataDir, 'brain', 'print-conv-with-db'), { recursive: true });

    const runtime = new AntigravityRuntimeProvider();
    const { messages, writer } = createWriter();
    await runtime.run('hello', { sessionId: 'app-print-1' }, writer, createContext());

    const totals = messages
      .filter((m) => m.kind === 'status' && m.text === 'token_budget')
      .map((m) => (m.tokenBudget as { total: number }).total);
    assert.deepEqual(totals, [512_000, 512_000]);

    // Without a conversation DB, total is 0 (unknown), never hardcoded 1048576
    process.env.AGY_PRINT_CONV_ID = 'print-conv-no-db';
    const second = createWriter();
    await runtime.run('hello', { sessionId: 'app-print-2' }, second.writer, createContext());
    const missingTotals = second.messages
      .filter((m) => m.kind === 'status' && m.text === 'token_budget')
      .map((m) => (m.tokenBudget as { total: number }).total);
    assert.deepEqual(missingTotals, [0, 0]);
  } finally {
    restoreEnv();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('AntigravityRuntimeProvider ACP path tracks real DB window across Turn 1 commit, Turn 2 reuse, and Turn 3 model switch', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-acp-data-'));
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ctx-acp-ws-'));
  const convId = 'acp-ctx-conv-1';
  const dbPath = path.join(dataDir, 'conversations', `${convId}.db`);
  await fs.mkdir(path.join(dataDir, 'brain', convId), { recursive: true });

  const blobGemini = buildGenMetadataBlob(512_000).toString('hex');
  const blobClaude = buildGenMetadataBlob(840_000).toString('hex');

  const restoreEnv = withEnv({
    CLOUDCLI_ANTIGRAVITY_ACP: '1',
    CLOUDCLI_ANTIGRAVITY_DATA_DIR: dataDir,
    AGY_TEST_DB_PATH: dbPath,
    AGY_TEST_CONV_ID: convId,
    AGY_TEST_BLOB_GEMINI: blobGemini,
    AGY_TEST_BLOB_CLAUDE: blobClaude,
  });

  const runtime = new AntigravityRuntimeProvider();
  try {
    // Turn 1 (brand-new Gemini session): mid-turn usage_update predates DB write,
    // settlement reads committed 512,000 and persists it.
    const turn1 = createWriter();
    await runtime.run('turn 1', { sessionId: 'app-acp-ctx', cwd: workspaceDir, model: 'gemini-4-neon', effort: 'high' }, turn1.writer, createContext());
    const turn1Totals = turn1.messages
      .filter((m) => m.kind === 'status' && m.text === 'token_budget')
      .map((m) => (m.tokenBudget as { total: number }).total);
    assert.deepEqual(turn1Totals, [1_048_576, 512_000]);

    // Turn 2 (same model reused): even the mid-turn usage_update immediately uses 512,000.
    const turn2 = createWriter();
    await runtime.run('turn 2', { sessionId: 'app-acp-ctx', cwd: workspaceDir, model: 'gemini-4-neon', effort: 'high' }, turn2.writer, createContext());
    const turn2Totals = turn2.messages
      .filter((m) => m.kind === 'status' && m.text === 'token_budget')
      .map((m) => (m.tokenBudget as { total: number }).total);
    assert.deepEqual(turn2Totals, [512_000, 512_000]);

    // Turn 3 (switch to Claude): before Claude's row commits, mid-turn must NOT
    // reuse Gemini's stale 512,000 (falls back to ACP's 1,000,000); settlement
    // reads Claude's committed 840,000 and persists it.
    const turn3 = createWriter();
    await runtime.run('turn 3', { sessionId: 'app-acp-ctx', cwd: workspaceDir, model: 'claude-sonnet-5-5', effort: 'high' }, turn3.writer, createContext());
    const turn3Totals = turn3.messages
      .filter((m) => m.kind === 'status' && m.text === 'token_budget')
      .map((m) => (m.tokenBudget as { total: number }).total);
    assert.deepEqual(turn3Totals, [1_000_000, 840_000]);

    // Wait briefly for the non-blocking token_usage.json write to flush.
    const usageFile = path.join(dataDir, 'brain', convId, 'token_usage.json');
    let persisted: { total?: number } | null = null;
    for (const deadline = Date.now() + 2_000; persisted?.total !== 840_000 && Date.now() < deadline;) {
      try {
        persisted = JSON.parse(await fs.readFile(usageFile, 'utf8')) as { total?: number };
      } catch {
        persisted = null;
      }
      if (persisted?.total !== 840_000) await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(persisted?.total, 840_000);
  } finally {
    await closeAntigravityAcpSessions();
    restoreEnv();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
});
