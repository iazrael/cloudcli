import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  AntigravityAcpSessionManager,
  SIDE_QUESTION_CLI_DIR_NAME,
} from '../list/antigravity/antigravity-acp-session-manager.js';
import { sessionsService } from '../services/sessions.service.js';
import { clearEnginePathCache } from '../list/antigravity/antigravity-engine-path.js';
import { antigravityFork, askAntigravitySideQuestion } from '../list/antigravity/antigravity-fork.provider.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const DatabaseSync = require(${JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))});
if (process.argv[2] !== 'acp') process.exit(0);
const dataDir = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
fs.appendFileSync(path.join(dataDir, 'argv.log'), JSON.stringify(process.argv.slice(2)) + '\\n');
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const sessionId = process.env.TEST_CHILD;
let nextServerReqId = 100;
const serverReqWaiters = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = nextServerReqId++;
  serverReqWaiters.set(id, resolve);
  send({ id, method, params });
});
let activePromptId = null;

const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const frame = JSON.parse(line);
  if (frame.id !== undefined && serverReqWaiters.has(frame.id)) {
    const resolve = serverReqWaiters.get(frame.id);
    serverReqWaiters.delete(frame.id);
    resolve(frame.result);
    return;
  }
  const { id, method, params } = frame;
  fs.appendFileSync(path.join(dataDir, 'frames'), line + '\\n');
  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  let result = {};
  if (method === 'initialize') {
    result = {
      agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } },
      agentInfo: { version: process.env.TEST_VERSION },
    };
  }
  if (method === 'session/fork') {
    result = {
      sessionId,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
      configOptions: [{ id: 'model', currentValue: 'neon', options: [{value:'neon'}, {value:'gemini-4-flash'}] }],
    };
    if (params.sessionId !== sessionId) {
      fs.mkdirSync(path.join(dataDir, 'conversations'), { recursive: true });
      const db = new DatabaseSync(path.join(dataDir, 'conversations', sessionId + '.db'));
      if (process.env.TEST_EMPTY_STEPS) {
        db.exec('CREATE TABLE steps(idx INTEGER)');
      } else if (process.env.TEST_BROKEN_DB) {
        db.exec('CREATE TABLE unrelated(x INTEGER)');
      } else {
        db.exec('CREATE TABLE steps(idx INTEGER); INSERT INTO steps VALUES (' +
          (params._meta?.jetbrains?.air?.fork?.messageId === 'step-0' ? 1 : 3) + ')');
      }
      db.close();
    }
  }
  if (method === 'session/set_config_option') {
    result = { configOptions: [{ id: 'model', currentValue: params.value, options: [{value:params.value}] }] };
  }
  if (method === 'session/close') {
    fs.appendFileSync(path.join(dataDir, 'closed.log'), params.sessionId + '\\n');
    result = {};
  }
  if (method === 'session/prompt') {
    activePromptId = id;
    if (process.env.TEST_PERMISSIONS) {
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking file.' } } } });
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'read_file', status: 'in_progress' } } });
      const readReply = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'c1', name: 'read_file', kind: 'read' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      fs.appendFileSync(path.join(dataDir, 'perm-replies.log'), JSON.stringify({ tool: 'read_file', reply: readReply }) + '\\n');
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'write_file', status: 'in_progress' } } });
      const writeReply = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'c2', name: 'write_file', kind: 'edit' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      fs.appendFileSync(path.join(dataDir, 'perm-replies.log'), JSON.stringify({ tool: 'write_file', reply: writeReply }) + '\\n');
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c3', name: 'run_command', status: 'in_progress' } } });
      const cmdReply = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'c3', name: 'run_command', kind: 'execute' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      fs.appendFileSync(path.join(dataDir, 'perm-replies.log'), JSON.stringify({ tool: 'run_command', reply: cmdReply }) + '\\n');
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } });
      activePromptId = null;
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }
    for (const sid of ['other', sessionId]) {
      send({
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } },
      });
    }
    if (process.env.TEST_HANG) return;
    activePromptId = null;
    result = { stopReason: 'end_turn' };
  }
  send({ id, result });
});
rl.on('close', () => {
  fs.appendFileSync(path.join(dataDir, 'exited.log'), 'eof\\n');
  process.exit(0);
});
`;

test('Antigravity forks preserve turn boundaries and side questions use strict read-only permission gating', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fork-'));
  const engine = path.join(dir, 'agy');
  const source = randomUUID();
  const child = randomUUID();
  const env = { ...process.env };
  t.after(() => {
    process.env = env;
    clearEnginePathCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, {
    CLOUDCLI_ANTIGRAVITY_PATH: engine,
    CLOUDCLI_ANTIGRAVITY_DATA_DIR: dir,
    TEST_CHILD: child,
    TEST_VERSION: '1.5.27',
  });
  fs.mkdirSync(path.join(dir, 'conversations'));
  fs.writeFileSync(engine, stub, { mode: 0o700 });
  clearEnginePathCache();

  // Main user settings.json with always-proceed must NEVER be mutated by side questions.
  const mainSettingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(mainSettingsPath, JSON.stringify({ toolPermission: 'always-proceed', theme: 'dark' }));

  const transcript = (id: string, entries: string[]) => {
    const logs = path.join(dir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), entries.join('\n'));
  };
  const rows = ['one', 'first', 'two', 'second'].map((content, step_index) =>
    JSON.stringify({ type: step_index % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT', step_index, content }));
  transcript(source, rows);

  const input = { providerSessionId: source, projectPath: dir, jsonlPath: '' };
  const sessions = new AntigravitySessionsProvider();
  const fork = (upToAnchorId?: string) => antigravityFork.forkSession({ ...input, upToAnchorId });
  const history = async (id: string) => (await sessions.fetchHistory(id)).messages;

  // Missing source DB fails fast before spawning agy.
  await assert.rejects(fork(), /was not found/);
  assert.ok(!fs.existsSync(path.join(dir, 'argv.log')), 'missing source must fail before spawning agy');

  // Create native source conversation DB.
  fs.writeFileSync(path.join(dir, 'conversations', `${source}.db`), '');

  await assert.rejects(fork('bad'), /Invalid/);
  await assert.rejects(fork('step-0'), /1.5.28/);

  process.env.TEST_VERSION = '1.5.28';
  const branch = await fork('step-0');
  assert.equal(branch.providerSessionId, child);
  assert.deepEqual((await history(child)).map((m) => m.content), ['one', 'first']);
  assert.equal((await history(child))[0].transcriptAnchorId, 'step-0');
  // Normal fork closed cleanly via session/close + stdin EOF and passed --include-default-customizations=false.
  const forkArgvs = fs.readFileSync(path.join(dir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  const lastForkArgv = forkArgvs[forkArgvs.length - 1];
  assert.deepEqual(lastForkArgv, [
    'acp',
    '--gemini-dir',
    path.dirname(dir),
    '--app-data-dir',
    path.basename(dir),
    '--include-default-customizations=false',
  ]);
  assert.ok(fs.readFileSync(path.join(dir, 'closed.log'), 'utf8').includes(child));
  assert.ok(fs.readFileSync(path.join(dir, 'exited.log'), 'utf8').includes('eof'));

  transcript(child, rows.slice(1));
  assert.equal((await history(child)).length, 4);
  process.env.TEST_CHILD = randomUUID();
  assert.equal((await history((await fork()).providerSessionId)).length, 4);

  const ask = (controller: AbortController, delta: (text: string) => void, model: string | null = null) =>
    askAntigravitySideQuestion({
      ...input, appSessionId: 'app', model, signal: controller.signal, question: 'test question',
    }, { delta });

  // Stale/duplicate fork id rejected.
  process.env.TEST_CHILD = source;
  await assert.rejects(fork(), /fresh fork/);
  assert.equal((await ask(new AbortController(), assert.fail)).status, 'error');
  assert.equal((await history(source)).length, 4);

  // Side question normal completion and graceful cancel.
  for (const cancel of [false, true]) {
    process.env.TEST_CHILD = randomUUID();
    if (cancel) process.env.TEST_HANG = '1';
    else delete process.env.TEST_HANG;
    const controller = new AbortController();
    let answer = '';
    const result = await ask(controller, (text) => {
      answer += text;
      if (cancel) controller.abort();
    });
    assert.equal(result.status, cancel ? 'error' : 'done');
    if (result.status === 'error') assert.match(result.error, /aborted/i);
    assert.equal(answer, 'OK');
    assert.ok(!fs.existsSync(path.join(dir, 'conversations', `${process.env.TEST_CHILD}.db`)));
  }
  delete process.env.TEST_HANG;

  // Side question read-only allowlist + write/command denial without killing process + model selection + strict settings isolation.
  process.env.TEST_CHILD = randomUUID();
  process.env.TEST_PERMISSIONS = '1';
  let streamedWithTools = '';
  const permResult = await ask(new AbortController(), (text) => { streamedWithTools += text; }, 'gemini-4-flash');
  delete process.env.TEST_PERMISSIONS;
  assert.equal(permResult.status, 'done');
  assert.equal(permResult.answer, 'Checking file.\n\nDone.');
  assert.equal(streamedWithTools, 'Checking file.\n\nDone.');
  assert.ok(!fs.existsSync(path.join(dir, 'conversations', `${process.env.TEST_CHILD}.db`)));

  // Verify isolated side-question settings.json has strict, while main settings.json is untouched.
  const mainSettingsAfter = JSON.parse(fs.readFileSync(mainSettingsPath, 'utf8'));
  assert.deepEqual(mainSettingsAfter, { toolPermission: 'always-proceed', theme: 'dark' });
  const sideSettings = JSON.parse(
    fs.readFileSync(path.join(dir, SIDE_QUESTION_CLI_DIR_NAME, 'settings.json'), 'utf8'),
  );
  assert.equal(sideSettings.toolPermission, 'strict');
  assert.deepEqual(sideSettings.permissions, {
    allow: [],
    ask: [],
    deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
  });
  assert.ok(sideSettings.trustedWorkspaces.includes(dir));

  // Verify permission replies: read_file allowed, write_file denied with reject_once, run_command cancelled.
  const permReplies = fs.readFileSync(path.join(dir, 'perm-replies.log'), 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line) as { tool: string; reply: { outcome: { outcome: string; optionId?: string } } });
  assert.deepEqual(permReplies, [
    { tool: 'read_file', reply: { outcome: { outcome: 'selected', optionId: 'allow' } } },
    { tool: 'write_file', reply: { outcome: { outcome: 'selected', optionId: 'deny' } } },
    { tool: 'run_command', reply: { outcome: { outcome: 'cancel' } } },
  ]);

  // Prerelease / `v`-prefixed semver is accepted for per-turn forks.
  process.env.TEST_VERSION = 'v1.6.4-beta.1';
  process.env.TEST_CHILD = randomUUID();
  const prereleaseBranch = await fork('step-0');
  assert.deepEqual((await history(prereleaseBranch.providerSessionId)).map((m) => m.content), ['one', 'first']);

  // Empty `steps` table (MAX(idx) === NULL) must NOT coerce null <= 0 and leak step-0.
  process.env.TEST_EMPTY_STEPS = '1';
  const emptyStepsChild = randomUUID();
  process.env.TEST_CHILD = emptyStepsChild;
  await fork();
  assert.deepEqual(await history(emptyStepsChild), []);
  delete process.env.TEST_EMPTY_STEPS;

  // Failed post-fork step (broken DB) must roll back and remove the newly created native DB.
  process.env.TEST_BROKEN_DB = '1';
  const failedChild = randomUUID();
  process.env.TEST_CHILD = failedChild;
  await assert.rejects(fork(), /no such table: steps/);
  assert.ok(
    !fs.existsSync(path.join(dir, 'conversations', `${failedChild}.db`)),
    'failed regular fork must clean up its orphaned native conversation DB',
  );
  delete process.env.TEST_BROKEN_DB;

  // Inspect all recorded JSON-RPC frames and spawn argvs.
  const frames = fs.readFileSync(path.join(dir, 'frames'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(frames.filter((f) => f.method === 'session/prompt' && f.params.sessionId === source).length, 0);
  // Side questions NEVER switch to plan mode.
  assert.equal(frames.filter((f) => f.method === 'session/set_mode' && f.params.modeId === 'plan').length, 0);
  // Side question forwarded _meta.antigravity.systemPrompt.append on session/fork.
  assert.ok(
    frames.some((f) => f.method === 'session/fork' && typeof f.params?._meta?.antigravity?.systemPrompt?.append === 'string'),
    'side question fork must pass _meta.antigravity.systemPrompt.append',
  );
  // Side question switched model via session/set_config_option.
  assert.ok(
    frames.some((f) => f.method === 'session/set_config_option' && f.params?.value === 'gemini-4-flash'),
    'side question must sync request.model via session/set_config_option',
  );
  // Side question cancellation sent session/cancel.
  assert.ok(
    frames.some((f) => f.method === 'session/cancel'),
    'side question abort must send session/cancel',
  );
  // Side question spawn argv includes data-dir isolation flags, --cli_dir_name cloudcli-side-question, --sandbox, and --include-default-customizations=false.
  const allArgvs = fs.readFileSync(path.join(dir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.ok(
    allArgvs.some((argv) =>
      argv[0] === 'acp'
      && argv.includes('--gemini-dir')
      && argv.includes(path.dirname(dir))
      && argv.includes('--app-data-dir')
      && argv.includes(path.basename(dir))
      && argv.includes('--cli_dir_name')
      && argv.includes(SIDE_QUESTION_CLI_DIR_NAME)
      && argv.includes('--sandbox')
      && argv.includes('--include-default-customizations=false'),
    ),
    'side question must spawn with data-dir isolation flags, --cli_dir_name, --sandbox, and --include-default-customizations=false',
  );
});

test('Antigravity message editing resolves user step anchors and rewinds via native ACP fork', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-edit-'));
  const engine = path.join(dir, 'agy');
  const source = randomUUID();
  const fork1 = randomUUID();
  const fork2 = randomUUID();
  const orphanFork = randomUUID();
  const env = { ...process.env };
  const previousDbPath = process.env.DATABASE_PATH;

  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();

  t.after(() => {
    closeConnection();
    process.env = env;
    if (previousDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDbPath;
    clearEnginePathCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  Object.assign(process.env, {
    CLOUDCLI_ANTIGRAVITY_PATH: engine,
    CLOUDCLI_ANTIGRAVITY_DATA_DIR: dir,
    TEST_CHILD: fork1,
    TEST_VERSION: '1.6.7',
  });
  fs.mkdirSync(path.join(dir, 'conversations'));
  fs.writeFileSync(engine, stub, { mode: 0o700 });
  clearEnginePathCache();

  const writeTranscript = (id: string, entries: Array<Record<string, unknown>>) => {
    const logs = path.join(dir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  };

  fs.writeFileSync(path.join(dir, 'conversations', `${source}.db`), '');
  writeTranscript(source, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '<USER_REQUEST>\nfirst prompt\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, content: 'first reply' },
    // Hidden system-only USER_INPUT must not create a phantom anchor.
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 2, content: '<SYSTEM_MESSAGE>\ninternal\n</SYSTEM_MESSAGE>' },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 3, content: '<USER_REQUEST>\nsecond prompt\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 4, content: 'second reply' },
  ]);

  const appSessionId = 'app-agy-edit-1';
  sessionsDb.createAppSession(appSessionId, 'antigravity', dir, 'Antigravity Edit Test');
  sessionsDb.assignProviderSessionId(appSessionId, source);

  const sessions = new AntigravitySessionsProvider();

  // 1. Anchor lookup matches visible user steps and ignores hidden/assistant/invalid steps.
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'step-0'), { found: true, resumeThroughId: null });
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'step-3'), { found: true, resumeThroughId: 'step-0' });
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'step-1'), { found: false, resumeThroughId: null });
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'step-2'), { found: false, resumeThroughId: null });
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'step-99'), { found: false, resumeThroughId: null });
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'not-a-step'), { found: false, resumeThroughId: null });

  // 2. Rewinding to step-0 branches via native ACP fork, supersedes source, and preserves Turn 1 history.
  await sessions.rewindSession(appSessionId, 'step-0');
  assert.equal(sessionsDb.isProviderSessionSuperseded(source, 'antigravity'), true);
  const afterRewind1 = sessionsDb.getSessionById(appSessionId);
  assert.equal(afterRewind1?.provider_session_id, fork1);
  assert.equal(afterRewind1?.jsonl_path, null);
  const historyAfterRewind1 = await sessions.fetchHistory(appSessionId, { providerSessionId: fork1 });
  assert.deepEqual(historyAfterRewind1.messages.map((m) => m.content), ['first prompt', 'first reply']);
  assert.equal(historyAfterRewind1.messages[0].transcriptAnchorId, 'step-0');

  // 3. Consecutive edit after a replacement turn lands on fork1's native transcript.
  writeTranscript(fork1, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 3, content: '<USER_REQUEST>\nrevised second\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 4, content: 'revised reply' },
  ]);
  assert.deepEqual(await sessions.resolveEditAnchor(appSessionId, 'step-3'), { found: true, resumeThroughId: 'step-0' });
  process.env.TEST_CHILD = fork2;
  await sessions.rewindSession(appSessionId, 'step-0');
  assert.equal(sessionsDb.isProviderSessionSuperseded(fork1, 'antigravity'), true);
  assert.equal(sessionsDb.getSessionById(appSessionId)?.provider_session_id, fork2);
  const historyAfterRewind2 = await sessions.fetchHistory(appSessionId, { providerSessionId: fork2 });
  assert.deepEqual(historyAfterRewind2.messages.map((m) => m.content), ['first prompt', 'first reply']);

  // 4. Rewind refuses to mutate DB while a resident session has a pending card.
  let pendingCard = true;
  const busyManager = new AntigravityAcpSessionManager({
    onSessionExit: () => {},
    hasPendingCards: (id) => id === appSessionId && pendingCard,
  }, engine);
  try {
    await assert.rejects(
      sessions.rewindSession(appSessionId, 'step-0'),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'SESSION_BUSY',
    );
    assert.equal(sessionsDb.getSessionById(appSessionId)?.provider_session_id, fork2);
    assert.equal(sessionsDb.isProviderSessionSuperseded(fork2, 'antigravity'), false);
  } finally {
    pendingCard = false;
    await busyManager.destroyAll();
  }

  // 5. Editing the very first prompt (keepThroughId === null) supersedes and detaches.
  await sessions.rewindSession(appSessionId, null);
  assert.equal(sessionsDb.isProviderSessionSuperseded(fork2, 'antigravity'), true);
  assert.equal(sessionsDb.getSessionById(appSessionId)?.provider_session_id, null);

  // 6. Permanently deleting the edited session cleans up every superseded native
  // Antigravity store so the synchronizer cannot resurrect pre-edit conversations.
  assert.ok(fs.existsSync(path.join(dir, 'conversations', `${source}.db`)));
  assert.ok(fs.existsSync(path.join(dir, 'conversations', `${fork1}.db`)));
  assert.ok(fs.existsSync(path.join(dir, 'conversations', `${fork2}.db`)));
  const deleted = await sessionsService.deleteOrArchiveSessionById(appSessionId, { force: true, deletedFromDisk: true });
  assert.equal(deleted.action, 'deleted');
  assert.equal(deleted.deletedFromDisk, true);
  assert.equal(fs.existsSync(path.join(dir, 'conversations', `${source}.db`)), false);
  assert.equal(fs.existsSync(path.join(dir, 'conversations', `${fork1}.db`)), false);
  assert.equal(fs.existsSync(path.join(dir, 'conversations', `${fork2}.db`)), false);

  // 7. If the session vanishes before rewind commits, the freshly created fork is rolled back.
  const vanishingSource = randomUUID();
  fs.writeFileSync(path.join(dir, 'conversations', `${vanishingSource}.db`), '');
  writeTranscript(vanishingSource, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '<USER_REQUEST>\nfirst\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, content: 'reply' },
  ]);
  const vanishingSessionId = 'app-agy-edit-vanish';
  sessionsDb.createAppSession(vanishingSessionId, 'antigravity', dir, 'Vanish');
  sessionsDb.assignProviderSessionId(vanishingSessionId, vanishingSource);
  process.env.TEST_CHILD = orphanFork;
  const origGetSession = sessionsDb.getSessionById.bind(sessionsDb);
  let reads = 0;
  sessionsDb.getSessionById = ((id: string) => {
    if (id === vanishingSessionId && ++reads === 2) return undefined;
    return origGetSession(id);
  }) as typeof sessionsDb.getSessionById;
  try {
    await assert.rejects(sessions.rewindSession(vanishingSessionId, 'step-0'), /was not found/);
    assert.ok(
      !fs.existsSync(path.join(dir, 'conversations', `${orphanFork}.db`)),
      'uncommitted edit fork must be cleaned up when session disappears mid-fork',
    );
  } finally {
    sessionsDb.getSessionById = origGetSession;
  }
});
