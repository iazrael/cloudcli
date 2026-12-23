/**
 * ZCode Runtime Resume/Fallback Tests
 *
 * Owns its stub app-server process so the resume flows don't share the
 * long-lived stub instance in `zcode-runtime.provider.test.ts` (sequential
 * creates against one stub interleave their pending server-request ids).
 *
 * Covers the -32004 recovery path: when the stored `provider_session_id` no
 * longer exists engine-side (engine restart/storage reset), `session/resume`
 * is attempted first and a replacement session is created only when the
 * resume fails, with the gateway's `setSessionId` making the new mapping
 * sticky.
 */

import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import type {
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

import { protocolClient } from '../list/zcode/zcode-protocol.client.js';
import { ZCodeRuntimeProvider } from '../list/zcode/zcode-runtime.provider.js';
import { ZCodeSessionsProvider } from '../list/zcode/zcode-sessions.provider.js';

const stubDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'zcode-resume-stub-'));
const stubPath = path.join(stubDir, 'zcode-stub.cjs');
const modeFilePath = path.join(stubDir, 'mode.txt');
const logFilePath = path.join(stubDir, 'stub-log.jsonl');

// Same contract as the shared runtime stub, plus a `session/resume` branch:
// mode "resume-fail" rejects with -32004, any other mode resumes cleanly.
const stubScript = `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');

const modeFile = process.env.ZCODE_STUB_MODE_FILE;
const logFile = process.env.ZCODE_STUB_LOG;
const sessionId = 'sess_stub_resume';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const log = (name, value) => {
  try { fs.appendFileSync(logFile, JSON.stringify({ name, value }) + '\\n'); } catch {}
};
const readMode = () => {
  try { return fs.readFileSync(modeFile, 'utf8').trim(); } catch { return 'ok'; }
};

let pendingCreateId = null;
let activeSession = null;
const finishCreate = () => {
  if (pendingCreateId === null) return;
  send({ id: pendingCreateId, result: { sessionId } });
  pendingCreateId = null;
  activeSession = sessionId;
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === undefined) {
    if (msg.id === 'server-1') finishCreate();
    return;
  }

  if (msg.method === 'session/releaseUnderDirectory') {
    log('release', msg.params);
    send({ id: msg.id, result: { released: [activeSession], busy: [] } });
    activeSession = null;
    return;
  }

  if (msg.method === 'session/resume') {
    log('session_resume_attempt', msg.params);
    for (const key of Object.keys(msg.params ?? {})) {
      // Real engines accept session-level mcpServers on resume too; the
      // managed execution bridge makes the runtime include it whenever the
      // user's zcode config carries the cloudcli-execution entry.
      if (key !== 'sessionId' && key !== 'mcpServers') {
        send({ id: msg.id, error: { code: -32602, message: 'Invalid params — (root): Unrecognized key: "' + key + '"' } });
        return;
      }
    }
    if (readMode() === 'resume-fail') {
      send({ id: msg.id, error: { code: -32004, message: 'Session is not active: ' + (msg.params?.sessionId ?? '') } });
      return;
    }
    activeSession = msg.params?.sessionId;
    send({ id: msg.id, result: { messages: [] } });
    return;
  }

  if (msg.method === 'session/create') {
    log('session_create_attempt', msg.params);
    pendingCreateId = msg.id;
    send({ id: 'server-1', method: 'session/requestRuntimePreferences', params: { sessionId, scope: 'runtime-materialization' } });
    return;
  }

  // A created session's first prompt comes as the legacy session/send, later
  // ones as the v4 sendText command.
  if (msg.method === 'session/send' || (msg.method === 'v4/command' && msg.params?.type === 'sendText')) {
    send({ id: msg.id, result: msg.method === 'v4/command' ? { commandId: msg.params.commandId, status: 'accepted', revisionAtDecision: 1 } : {} });
    send({ method: 'session/event', params: { sessionId: activeSession, type: 'model_streaming', payload: { kind: 'text_delta', delta: 'hi there' } } });
    send({ method: 'session/event', params: { sessionId: activeSession, type: 'turn_complete', payload: { usage: { inputTokens: 3, outputTokens: 4 } } } });
    return;
  }

  send({ id: msg.id, result: {} });
});
`;

fsSync.writeFileSync(stubPath, stubScript);
fsSync.writeFileSync(modeFilePath, 'ok\n');
fsSync.writeFileSync(logFilePath, '');

const cliConfigDir = path.join(stubDir, 'cli');
fsSync.mkdirSync(cliConfigDir, { recursive: true });
fsSync.writeFileSync(path.join(cliConfigDir, 'config.json'), JSON.stringify({
  provider: {
    'bigmodel-coding-plan': {
      kind: 'anthropic',
      options: {
        apiKey: 'resume-test-key',
        baseURL: 'https://example.invalid/api/anthropic',
      },
      models: {
        'GLM-5.3-Flash': {
          reasoning: { enabled: true, levels: ['low', 'high', 'max'], defaultLevel: 'max' },
        },
      },
    },
  },
  model: 'bigmodel-coding-plan/GLM-5.3-Flash',
}));

process.env.CLOUDCLI_ZCODE_ENGINE = stubPath;
process.env.ZCODE_STUB_MODE_FILE = modeFilePath;
process.env.ZCODE_STUB_LOG = logFilePath;
process.env.ZCODE_STORAGE_DIR = stubDir;

// See the shared runtime test file: the run reads the session row via
// sessionsDb, which needs a migrated app database to exist.
const resumeTestDbPath = path.join(stubDir, 'auth.db');
fsSync.writeFileSync(resumeTestDbPath, '');
process.env.DATABASE_PATH = resumeTestDbPath;

before(async () => {
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  await protocolClient.shutdown();
});

const sessionsProvider = new ZCodeSessionsProvider();

const resumedContext: ProviderRuntimeContext = {
  resolveProviderSessionId: () => 'sess_existing_1',
  resolveResumeModel: async () => 'GLM-5.3-Flash',
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'GLM-5.3-Flash' }),
  normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
  isProviderInstalled: async () => true,
};

const createWriter = (): { messages: NormalizedMessage[]; writer: ProviderRuntimeWriter } => {
  const messages: NormalizedMessage[] = [];
  const writer: ProviderRuntimeWriter = {
    userId: null,
    send: (data: unknown) => messages.push(data as NormalizedMessage),
    setSessionId: () => undefined,
  };
  return { messages, writer };
};

test('runtime resumes an existing provider session without creating a new one', async () => {
  fsSync.writeFileSync(modeFilePath, 'ok\n');
  const runtime = new ZCodeRuntimeProvider();
  const { messages, writer } = createWriter();

  const result = await runtime.run('hello', { sessionId: 'app-sess-resume', cwd: stubDir }, writer, resumedContext);

  // The resumed run keeps the stored provider session id and skips the
  // create path (no session_created event).
  assert.deepEqual(result, { sessionId: 'sess_existing_1', success: true });
  assert.equal(messages.filter((msg) => msg.kind === 'session_created').length, 0);
  const delta = messages.find((msg) => msg.kind === 'stream_delta');
  assert.equal(delta?.content, 'hi there');

  const resumeAttempts = fsSync.readFileSync(logFilePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { name: string; value: Record<string, unknown> })
    .filter((entry) => entry.name === 'session_resume_attempt');
  assert.equal(resumeAttempts.length, 1);
  // `mcpServers` mirrors the real user config (managed execution bridge) and
  // is stripped so the wire shape stays assertable without that dependency.
  const { mcpServers: _ignored, ...resumeParams } = resumeAttempts[0]?.value ?? {};
  void _ignored;
  assert.deepEqual(resumeParams, { sessionId: 'sess_existing_1' });
});

test('runtime falls back to a replacement session when resume fails', async () => {
  fsSync.writeFileSync(modeFilePath, 'resume-fail\n');
  const runtime = new ZCodeRuntimeProvider();
  const { messages, writer } = createWriter();
  const assignedIds: string[] = [];
  const recordingWriter: ProviderRuntimeWriter = {
    ...writer,
    setSessionId: (id: string) => assignedIds.push(id),
  };
  const fallbackContext: ProviderRuntimeContext = {
    ...resumedContext,
    resolveProviderSessionId: () => 'sess_orphaned_1',
  };

  const result = await runtime.run('hello', { sessionId: 'app-sess-orphan', cwd: stubDir }, recordingWriter, fallbackContext);

  // The orphaned id is replaced: the run uses the fresh session and the
  // gateway's setSessionId call makes the replacement mapping sticky.
  assert.deepEqual(result, { sessionId: 'sess_stub_resume', success: true });
  assert.deepEqual(assignedIds, ['sess_stub_resume']);
  assert.equal(messages.filter((msg) => msg.kind === 'session_created').length, 1);
});

test('strict task resume refuses a lost engine session without creating a replacement', async () => {
  fsSync.writeFileSync(modeFilePath, 'resume-fail\n');
  const runtime = new ZCodeRuntimeProvider();
  const { messages, writer } = createWriter();
  await assert.rejects(runtime.run('hello', { sessionId: 'app-strict-lost', cwd: stubDir, strictResume: true }, writer, resumedContext), /原会话/);
  assert.equal(messages.some((message) => message.kind === 'session_created'), false);
});

test('strict task resume refuses a missing native mapping', async () => {
  const runtime = new ZCodeRuntimeProvider();
  const { messages, writer } = createWriter();
  await assert.rejects(runtime.run('hello', { sessionId: 'app-strict-unmapped', cwd: stubDir, strictResume: true }, writer, { ...resumedContext, resolveProviderSessionId: () => null }), /原会话/);
  assert.equal(messages.some((message) => message.kind === 'session_created'), false);
});

/**
 * Last `session_create_attempt` entry the stub recorded, if any. The managed
 * execution bridge adds `mcpServers` from the real user config, which tests
 * must not depend on (the payload builder itself is covered by
 * zcode-session-mcp.test.ts), so it is stripped here.
 */
function readLastCreateAttempt(): Record<string, unknown> | undefined {
  const value = fsSync.readFileSync(logFilePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { name: string; value: Record<string, unknown> })
    .filter((entry) => entry.name === 'session_create_attempt')
    .at(-1)?.value;
  if (value === undefined) return undefined;
  const { mcpServers: _ignored, ...params } = value;
  void _ignored;
  return params;
}

test('a fresh create seeds the session-level model selection for the engine title call', async () => {
  fsSync.writeFileSync(modeFilePath, 'ok\n');
  const runtime = new ZCodeRuntimeProvider();
  const { writer } = createWriter();
  // The engine's turn-0 title generation resolves its model from the
  // session-level selection, so the create must carry the run's resolved
  // selection instead of letting the engine default (the legacy
  // cli-config provider) apply.
  const freshContext: ProviderRuntimeContext = {
    ...resumedContext,
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'bigmodel-coding-plan/GLM-5.3-Flash',
  };

  const result = await runtime.run('hello', { sessionId: 'app-sess-create-model', cwd: stubDir }, writer, freshContext);

  assert.deepEqual(result, { sessionId: 'sess_stub_resume', success: true });
  assert.deepEqual(readLastCreateAttempt(), {
    workspace: {
      workspacePath: stubDir,
      workspaceKey: stubDir,
    },
    model: {
      providerId: 'bigmodel-coding-plan',
      modelId: 'GLM-5.3-Flash',
      options: { reasoningLevel: 'max' },
    },
    // The create handler stringifies the model into "providerId/modelId" and
    // drops its options; only the separate top-level `thoughtLevel` field
    // lands the reasoning level in the session-level selection. Without it
    // the turn-0 title call dies on "Reasoning level is required".
    thoughtLevel: 'max',
  });
});

test('a fresh create with no resolvable model succeeds and omits the model field', async () => {
  fsSync.writeFileSync(modeFilePath, 'ok\n');
  const runtime = new ZCodeRuntimeProvider();
  const { writer } = createWriter();
  const noModelContext: ProviderRuntimeContext = {
    ...resumedContext,
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  };

  const result = await runtime.run('hello', { sessionId: 'app-sess-create-nomodel', cwd: stubDir }, writer, noModelContext);

  assert.deepEqual(result, { sessionId: 'sess_stub_resume', success: true });
  assert.deepEqual(readLastCreateAttempt(), {
    workspace: {
      workspacePath: stubDir,
      workspaceKey: stubDir,
    },
  });
});

test('archive releases the idle directory and the next run resumes the same session', async () => {
  fsSync.writeFileSync(modeFilePath, 'ok\n');
  const runtime = new ZCodeRuntimeProvider();
  const { writer } = createWriter();
  const options = { sessionId: 'app-archive', cwd: path.join(stubDir, 'archive') };
  await runtime.run('first', options, writer, resumedContext);
  await runtime.releaseSession(options.sessionId);
  assert.match(fsSync.readFileSync(logFilePath, 'utf8'), /"release"/);
  assert.deepEqual(await runtime.run('again', options, writer, resumedContext), {
    sessionId: 'sess_existing_1', success: true,
  });
});

test('forceNewSession skips session/resume for synthetic ephemeral session IDs and creates directly', async () => {
  fsSync.writeFileSync(modeFilePath, 'ok\n');
  fsSync.writeFileSync(logFilePath, '');
  const runtime = new ZCodeRuntimeProvider();
  const { writer } = createWriter();
  const syntheticSessionId = 'bot-consolidate-zcode-fresh-1';
  const fallbackContext: ProviderRuntimeContext = {
    ...resumedContext,
    // Mirrors sessionsService.resolveProviderSessionId returning unknown IDs verbatim.
    resolveProviderSessionId: (id: string) => id,
  };

  const result = await runtime.run(
    'extract summary',
    { sessionId: syntheticSessionId, forceNewSession: true, cwd: stubDir },
    writer,
    fallbackContext,
  );

  assert.deepEqual(result, { sessionId: 'sess_stub_resume', success: true });
  const events = fsSync.readFileSync(logFilePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { name: string; value: Record<string, unknown> });
  assert.equal(
    events.some((entry) => entry.name === 'session_resume_attempt'),
    false,
    'forceNewSession must not send a redundant session/resume RPC',
  );
  assert.equal(
    events.some((entry) => entry.name === 'session_create_attempt'),
    true,
    'forceNewSession must create a new session directly',
  );
});
