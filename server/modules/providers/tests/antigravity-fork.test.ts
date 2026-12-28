import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SIDE_QUESTION_CLI_DIR_NAME } from '../list/antigravity/antigravity-acp-session-manager.js';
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
