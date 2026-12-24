import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { clearEnginePathCache } from '../list/antigravity/antigravity-engine-path.js';
import { antigravityFork, askAntigravitySideQuestion } from '../list/antigravity/antigravity-fork.provider.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const DatabaseSync = require(${JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))});
if (process.argv[2] !== 'acp') process.exit(0);
const send = frame => console.log(JSON.stringify({jsonrpc:'2.0', ...frame}));
const sessionId = process.env.TEST_CHILD;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  fs.appendFileSync('frames', line+'\\n');
  let result = {};
  if (method === 'initialize') result = {
    agentCapabilities:{sessionCapabilities:{fork:{}}}, agentInfo:{version:process.env.TEST_VERSION}
  };
  if (method === 'session/fork') {
    result = {sessionId};
    if (params.sessionId !== sessionId) {
      fs.mkdirSync('conversations', { recursive: true });
      const db = new DatabaseSync('conversations/'+sessionId+'.db');
      if (process.env.TEST_EMPTY_STEPS) {
        db.exec('CREATE TABLE steps(idx INTEGER)');
      } else if (process.env.TEST_BROKEN_DB) {
        db.exec('CREATE TABLE unrelated(x INTEGER)');
      } else {
        db.exec('CREATE TABLE steps(idx INTEGER); INSERT INTO steps VALUES ('+
          (params._meta?.jetbrains?.air?.fork?.messageId === 'step-0' ? 1 : 3)+')');
      }
      db.close();
    }
  }
  if (method === 'session/prompt') {
    if (process.env.TEST_TOOL) {
      send({method:'session/update',params:{sessionId, update:{sessionUpdate:'tool_call'}}});
      return;
    }
    for (const sid of ['other', sessionId]) send({method:'session/update',params:{sessionId:sid,
      update:{sessionUpdate:'agent_message_chunk', content:{type:'text',text:'OK'}}}});
    if (process.env.TEST_HANG) return;
    result = {stopReason:'end_turn'};
  }
  send({id,result});
});
`;

test('Antigravity forks preserve turn boundaries and isolate side questions', async (t) => {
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
    CLOUDCLI_ANTIGRAVITY_PATH: engine, CLOUDCLI_ANTIGRAVITY_DATA_DIR: dir,
    TEST_CHILD: child, TEST_VERSION: '1.5.27',
  });
  fs.mkdirSync(path.join(dir, 'conversations'));
  fs.writeFileSync(engine, stub, { mode: 0o700 });
  clearEnginePathCache();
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
  await assert.rejects(fork('bad'), /Invalid/);
  await assert.rejects(fork('step-0'), /1.5.28/);
  process.env.TEST_VERSION = '1.5.28';
  const branch = await fork('step-0');
  const history = async (id: string) => (await sessions.fetchHistory(id)).messages;
  assert.equal(branch.providerSessionId, child);
  assert.deepEqual((await history(child)).map(m => m.content), ['one', 'first']);
  assert.equal((await history(child))[0].transcriptAnchorId, 'step-0');
  transcript(child, rows.slice(1));
  assert.equal((await history(child)).length, 4);
  process.env.TEST_CHILD = randomUUID();
  assert.equal((await history((await fork()).providerSessionId)).length, 4);

  const ask = (controller: AbortController, delta: (text: string) => void) => askAntigravitySideQuestion({
    ...input, appSessionId: 'app', model: null, signal: controller.signal, question: 'test',
  }, { delta });
  process.env.TEST_CHILD = source;
  await assert.rejects(fork(), /fresh fork/);
  assert.equal((await ask(new AbortController(), assert.fail)).status, 'error');
  assert.equal((await history(source)).length, 4);
  for (const cancel of [false, true]) {
    process.env.TEST_CHILD = randomUUID();
    if (cancel) process.env.TEST_HANG = '1';
    const controller = new AbortController();
    let answer = '';
    const result = await ask(controller, text => {
      answer += text;
      if (cancel) controller.abort();
    });
    assert.equal(result.status, cancel ? 'error' : 'done');
    assert.equal(answer, 'OK');
    assert.ok(!fs.existsSync(path.join(dir, 'conversations', process.env.TEST_CHILD + '.db')));
  }
  process.env.TEST_CHILD = randomUUID();
  process.env.TEST_TOOL = '1';
  const toolBlocked = await ask(new AbortController(), assert.fail);
  assert.equal(toolBlocked.status, 'error');
  assert.match(toolBlocked.error, /invoke a tool/i);
  assert.ok(!fs.existsSync(path.join(dir, 'conversations', process.env.TEST_CHILD + '.db')));
  delete process.env.TEST_TOOL;

  // Prerelease / `v`-prefixed semver is accepted for per-turn forks.
  process.env.TEST_VERSION = 'v1.6.3-beta.1';
  process.env.TEST_CHILD = randomUUID();
  const prereleaseBranch = await fork('step-0');
  assert.deepEqual((await history(prereleaseBranch.providerSessionId)).map(m => m.content), ['one', 'first']);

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
    !fs.existsSync(path.join(dir, 'conversations', failedChild + '.db')),
    'failed regular fork must clean up its orphaned native conversation DB',
  );
  delete process.env.TEST_BROKEN_DB;

  // Missing `conversations/` directory (ENOENT) is tolerated cleanly during pre-scan.
  fs.rmSync(path.join(dir, 'conversations'), { recursive: true, force: true });
  process.env.TEST_CHILD = randomUUID();
  const recreatedBranch = await fork('step-0');
  assert.deepEqual((await history(recreatedBranch.providerSessionId)).map(m => m.content), ['one', 'first']);

  const frames = fs.readFileSync(path.join(dir, 'frames'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.filter(f => f.method === 'session/prompt' && f.params.sessionId === source).length, 0);
});
