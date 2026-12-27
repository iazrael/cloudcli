/**
 * Antigravity Chat End-to-End Test
 *
 * Boots the REAL server (server/index.ts) as a child process with a fully
 * isolated environment (temp HOME, temp database, stub `agy acp` binary), then
 * exercises the exact path the WebUI uses:
 *
 *   register (REST) → create app session (REST) → WebSocket /ws →
 *   chat.send → stream_delta/complete → chat.abort
 *
 * The stub `agy` records its argv and speaks the ACP JSON-RPC wire protocol,
 * so no login or network access is needed.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const tsxCliPath = require.resolve('tsx/cli');
const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '..', '..', '..', '..');

// --------------- stub `agy acp` binary ---------------
const stubDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-stub-'));
const stubPath = path.join(stubDir, 'agy');
const argsFilePath = path.join(stubDir, 'args.txt');
const promptLogPath = path.join(stubDir, 'prompts.jsonl');
const cwdFilePath = path.join(stubDir, 'cwd.txt');
const sleepModeMarkerPath = path.join(stubDir, 'sleep-mode');
const failModeMarkerPath = path.join(stubDir, 'fail-mode');
const multiSegmentMarkerPath = path.join(stubDir, 'multi-segment');

const stubScript = `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === '--version') { process.stdout.write('agy e2e'); process.exit(0); }
if (process.argv[2] === 'models') { process.stdout.write('gemini-4-neon-high'); process.exit(0); }
fs.writeFileSync(process.env.AGY_ARGS_FILE, process.argv.slice(2).join('\\n') + '\\n');
if (process.env.AGY_CWD_FILE) fs.writeFileSync(process.env.AGY_CWD_FILE, process.cwd() + '\\n');

const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
let sessionId = 'stub-conv-1';
let pendingPromptId = null;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});
process.on('SIGTERM', () => process.exit(0));

function handle(frame) {
  const { id, method, params } = frame;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
    return;
  }
  if (method === 'session/new') {
    if (process.env.AGY_MULTI_FILE && fs.existsSync(process.env.AGY_MULTI_FILE)) {
      sessionId = 'stub-conv-multi';
    } else {
      sessionId = 'stub-conv-1';
    }
    send({
      id,
      result: {
        sessionId,
        _meta: { antigravity: { tier: { name: 'Fixture Pro' } } },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
        models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-4-neon-high' }] },
      },
    });
    return;
  }
  if (method === 'session/load') {
    sessionId = params.sessionId;
    send({
      id,
      result: {
        sessionId,
        _meta: { antigravity: { tier: { name: 'Fixture Pro' } } },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
        models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-4-neon-high' }] },
      },
    });
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_model') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    if (pendingPromptId !== null) {
      const pid = pendingPromptId;
      pendingPromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    const text = params?.prompt?.[0]?.text ?? '';
    fs.appendFileSync(process.env.AGY_PROMPT_LOG, JSON.stringify({ sessionId: params.sessionId, text }) + '\\n');
    if (process.env.AGY_FAIL_FILE && fs.existsSync(process.env.AGY_FAIL_FILE)) {
      send({ id, error: { code: -32000, message: 'agy: quota exceeded for project' } });
      return;
    }
    if (process.env.AGY_MODE_FILE && fs.existsSync(process.env.AGY_MODE_FILE)) {
      pendingPromptId = id;
      return;
    }
    if (process.env.AGY_MULTI_FILE && fs.existsSync(process.env.AGY_MULTI_FILE)) {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First segment.' } } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'pwd' }, status: 'in_progress' } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'run_command', status: 'completed', content: [{ type: 'text', text: '/tmp' }] } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second segment.' } } } });
      send({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 7 } } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE-FIXTURE-DO-NOT-FORWARD' } } } });
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 42 } } });
  }
}
`;

fsSync.writeFileSync(stubPath, stubScript, { mode: 0o755 });

// --------------- isolated server environment ---------------
const e2eHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-home-'));
const agyDataDir = path.join(e2eHome, 'agy-data');
fsSync.mkdirSync(agyDataDir, { recursive: true });
fsSync.writeFileSync(path.join(agyDataDir, 'antigravity-oauth-token'), JSON.stringify({ email: 'tester@example.test', refresh_token: 'test-fixture-only' }), { mode: 0o600 });

let serverProcess: ChildProcess | null = null;
let serverPort = 0;
let authToken = '';
const serverOutput: string[] = [];

async function waitForServerHealth(timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverProcess?.exitCode !== null && serverProcess?.exitCode !== undefined) {
      throw new Error(`server exited early with code ${serverProcess.exitCode}:\n${serverOutput.join('')}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${serverPort}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms:\n${serverOutput.join('')}`);
}

async function readBoundServerPort(timeoutMs = 60_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverProcess?.exitCode !== null && serverProcess?.exitCode !== undefined) {
      throw new Error(`server exited early with code ${serverProcess.exitCode}:\n${serverOutput.join('')}`);
    }
    const found = serverOutput.join('').match(/Server listening on bound port (\d+)/);
    if (found) return Number.parseInt(found[1]!, 10);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server never reported its bound port within ${timeoutMs}ms:\n${serverOutput.join('')}`);
}

before(async () => {
  serverProcess = spawn(process.execPath, [tsxCliPath, 'server/index.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: e2eHome,
      SERVER_PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_PATH: path.join(e2eHome, 'auth.db'),
      JWT_SECRET: 'antigravity-e2e-secret',
      CLOUDCLI_ANTIGRAVITY_PATH: stubPath,
      CLOUDCLI_ANTIGRAVITY_DATA_DIR: agyDataDir,
      AGY_ARGS_FILE: argsFilePath,
      AGY_PROMPT_LOG: promptLogPath,
      AGY_CWD_FILE: cwdFilePath,
      AGY_MODE_FILE: sleepModeMarkerPath,
      AGY_FAIL_FILE: failModeMarkerPath,
      AGY_MULTI_FILE: multiSegmentMarkerPath,
    },
  });
  serverProcess.stdout?.on('data', (chunk: Buffer) => serverOutput.push(chunk.toString()));
  serverProcess.stderr?.on('data', (chunk: Buffer) => serverOutput.push(chunk.toString()));

  serverPort = await readBoundServerPort();
  await waitForServerHealth();

  const registerResponse = await fetch(`http://127.0.0.1:${serverPort}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'e2e-user', password: 'e2e-password' }),
  });
  if (!registerResponse.ok) {
    throw new Error(`register failed with ${registerResponse.status}: ${await registerResponse.text()}`);
  }
  const registerBody = await registerResponse.json() as { token: string };
  authToken = registerBody.token;
  assert.ok(authToken, 'register must return a JWT');
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        serverProcess?.kill('SIGKILL');
        resolve();
      }, 5_000);
      serverProcess?.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  await fs.rm(stubDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await fs.rm(e2eHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// --------------- helpers ---------------

type WireMessage = Record<string, unknown> & { kind?: string };

function connectWebSocket(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/ws?token=${authToken}`);
    const messages: WireMessage[] = [];
    ws.on('message', (data: Buffer) => {
      try {
        messages.push(JSON.parse(data.toString()) as WireMessage);
      } catch {
        // ignore non-JSON frames
      }
    });
    ws.once('error', reject);
    ws.once('open', () => {
      ws.off('error', reject);
      (ws as WebSocket & { messages: WireMessage[] }).messages = messages;
      resolve(ws);
    });
  });
}

async function waitFor(
  ws: WebSocket,
  predicate: (message: WireMessage) => boolean,
  label: string,
  sessionId?: string,
): Promise<WireMessage> {
  const messages = (ws as WebSocket & { messages: WireMessage[] }).messages;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const found = messages.find((message) => predicate(message) && (sessionId === undefined || message.sessionId === sessionId));
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}; received so far: ${JSON.stringify(messages, null, 2)}`);
}

function sendChat(ws: WebSocket, sessionId: string, content: string): void {
  ws.send(JSON.stringify({ type: 'chat.send', sessionId, content, options: {} }));
}

async function createAppSession(initialMessage: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${serverPort}/api/providers/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({ provider: 'antigravity', projectPath: repoRoot, initialMessage }),
  });
  if (response.status !== 201) {
    throw new Error(`session creation failed with ${response.status}: ${await response.text()}`);
  }
  const body = await response.json() as { success: boolean; data: { sessionId: string } };
  assert.equal(body.success, true);
  return body.data.sessionId;
}

async function readRecordedArgs(): Promise<string[]> {
  const content = await fs.readFile(argsFilePath, 'utf8');
  return content.split('\n').filter((line) => line.length > 0);
}

async function readRecordedPrompts(): Promise<Array<{ sessionId: string; text: string }>> {
  try {
    const content = await fs.readFile(promptLogPath, 'utf8');
    return content.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { sessionId: string; text: string });
  } catch {
    return [];
  }
}

async function waitForPromptText(expected: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const prompts = await readRecordedPrompts();
    if (prompts.some((entry) => entry.text.includes(expected))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`stub agy did not receive prompt "${expected}" in time`);
}

async function readRecordedCwd(): Promise<string> {
  const content = await fs.readFile(cwdFilePath, 'utf8');
  return content.trim();
}

function messagesHaveKind(ws: WebSocket, kind: string): boolean {
  return (ws as WebSocket & { messages: WireMessage[] }).messages.some((msg) => msg.kind === kind);
}

// --------------- tests ---------------

test('chat.send drives the full WebUI path over ACP: REST session → WS stream → remapped terminal events', async () => {
  const ws = await connectWebSocket();
  try {
    const appSessionId = await createAppSession('hello from e2e');
    sendChat(ws, appSessionId, 'hello from e2e');

    const delta = await waitFor(ws, (msg) => msg.kind === 'stream_delta', 'stream_delta', appSessionId);
    assert.equal(delta.content, 'OK');
    assert.equal(delta.sessionId, appSessionId, 'stream deltas must carry the stable app session id');

    const upsert = await waitFor(ws, (msg) => msg.kind === 'session_upserted', 'session_upserted', appSessionId);
    assert.equal(upsert.sessionId, appSessionId);
    assert.equal(upsert.providerSessionId, 'stub-conv-1', 'canonical upsert maps the app id to the provider id');

    const complete = await waitFor(ws, (msg) => msg.kind === 'complete', 'complete', appSessionId);
    assert.equal(complete.sessionId, appSessionId, 'complete must be remapped to the app session id');
    assert.equal(complete.actualSessionId, appSessionId, 'provider-native ids must never reach the client');
    assert.equal(complete.tokens, 42);
    assert.equal(complete.exitCode, 0);

    assert.equal(
      messagesHaveKind(ws, 'session_created'),
      false,
      'session_created events are swallowed by the gateway writer',
    );

    const frames = (ws as WebSocket & { messages: WireMessage[] }).messages;
    assert.doesNotMatch(JSON.stringify(frames), /PRIVATE-FIXTURE-DO-NOT-FORWARD/);
    const started = frames.find(frame => frame.text === 'antigravity_thinking_started');
    const ended = frames.find(frame => frame.text === 'antigravity_thinking_ended');
    assert.ok(started?.id && ended?.id === started.id);
    const getProvider = async (route: string) => {
      const response = await fetch(`http://127.0.0.1:${serverPort}/api/providers/antigravity/${route}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      assert.equal(response.status, 200);
      const body = await response.json() as { data: {
        antigravityAccount: { tier?: string }; models: { OPTIONS: Array<{ value: string }> } | null;
      } };
      return body.data;
    };
    assert.equal((await getProvider('auth/status')).antigravityAccount.tier, 'Fixture Pro');
    assert.equal((await getProvider(`sessions/${appSessionId}/models`)).models?.OPTIONS[0].value, 'gemini-4-neon-high');
    assert.equal((await getProvider(`sessions/${await createAppSession('not started')}/models`)).models, null);

    const args = await readRecordedArgs();
    assert.equal(args[0], 'acp', `expected acp subcommand in stub argv: ${JSON.stringify(args)}`);
    assert.equal(await readRecordedCwd(), repoRoot, 'agy must be spawned with the session project as its cwd');
    const addDirIndex = args.indexOf('--add-dir');
    assert.notEqual(addDirIndex, -1, `agy must receive an explicit workspace: ${JSON.stringify(args)}`);
    assert.equal(args[addDirIndex + 1], repoRoot, '--add-dir must carry the session project path');
  } finally {
    ws.close();
  }
});

test('a multi-segment turn emits stream_end at each text segment boundary', async () => {
  const ws = await connectWebSocket();
  try {
    await fs.writeFile(multiSegmentMarkerPath, 'multi');
    const appSessionId = await createAppSession('two segments please');
    sendChat(ws, appSessionId, 'two segments please');

    await waitFor(ws, (msg) => msg.kind === 'complete' && msg.sessionId === appSessionId, 'complete for multi-segment run');

    const timeline = (ws as WebSocket & { messages: WireMessage[] }).messages
      .filter((msg) => (
        msg.sessionId === appSessionId
        && ['stream_delta', 'stream_end', 'tool_use', 'tool_result', 'complete'].includes(String(msg.kind))
      ))
      .map((msg) => (msg.kind === 'stream_delta' ? `delta:${msg.content}` : String(msg.kind)));

    assert.deepEqual(timeline, [
      'delta:First segment.',
      'stream_end',
      'tool_use',
      'tool_result',
      'delta:Second segment.',
      'stream_end',
      'complete',
    ]);
  } finally {
    await fs.rm(multiSegmentMarkerPath, { force: true });
    ws.close();
  }
});

test('a second chat.send continues the resident ACP conversation on the same provider session id', async () => {
  const ws = await connectWebSocket();
  try {
    const appSessionId = await createAppSession('first turn');
    sendChat(ws, appSessionId, 'first turn');
    await waitFor(ws, (msg) => msg.kind === 'complete' && msg.sessionId === appSessionId, 'first complete');

    sendChat(ws, appSessionId, 'second turn');
    await waitForPromptText('second turn');
    const secondComplete = await waitFor(
      ws,
      (msg) => msg.kind === 'complete' && msg.sessionId === appSessionId && (ws as WebSocket & { messages: WireMessage[] }).messages.filter((m) => m.kind === 'complete' && m.sessionId === appSessionId).length >= 2,
      'second complete',
    );
    assert.equal(secondComplete.exitCode, 0);

    const prompts = await readRecordedPrompts();
    const secondPrompt = prompts.find((entry) => entry.text.includes('second turn'));
    assert.ok(secondPrompt, 'second turn prompt must be delivered to ACP session');
    assert.equal(secondPrompt.sessionId, 'stub-conv-1');
  } finally {
    ws.close();
  }
});

test('chat.abort cancels a running ACP turn and emits exactly one aborted complete', async () => {
  const ws = await connectWebSocket();
  try {
    await fs.writeFile(sleepModeMarkerPath, 'sleep');
    const appSessionId = await createAppSession('abort me');
    sendChat(ws, appSessionId, 'abort me');
    await waitForPromptText('abort me');

    ws.send(JSON.stringify({ type: 'chat.abort', sessionId: appSessionId }));

    const completions = new Map<string, WireMessage>();
    const messages = (ws as WebSocket & { messages: WireMessage[] }).messages;
    const collectCompletions = () => {
      for (const msg of messages) {
        if (msg.kind === 'complete' && msg.sessionId === appSessionId) {
          completions.set(String(msg.id), msg);
        }
      }
    };
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      collectCompletions();
      if (completions.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    collectCompletions();

    const completionList = [...completions.values()];
    assert.equal(completionList.length, 1, `expected exactly one complete, got ${JSON.stringify(completionList)}`);
    assert.equal(completionList[0].aborted, true);
    assert.equal(messagesHaveKind(ws, 'error'), false, 'abort must not surface as an error');
  } finally {
    await fs.rm(sleepModeMarkerPath, { force: true });
    ws.close();
  }
});

test('a failing ACP turn surfaces the error to the WebUI client and still completes', async () => {
  const ws = await connectWebSocket();
  try {
    await fs.writeFile(failModeMarkerPath, 'fail');
    const appSessionId = await createAppSession('trigger failure');
    sendChat(ws, appSessionId, 'trigger failure');

    await waitFor(ws, (msg) => (
      msg.kind === 'error' && msg.sessionId === appSessionId
        && String(msg.content).includes('quota exceeded')
    ), 'error carrying the ACP failure message');

    const completions = new Map<string, WireMessage>();
    const messages = (ws as WebSocket & { messages: WireMessage[] }).messages;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      for (const msg of messages) {
        if (msg.kind === 'complete' && msg.sessionId === appSessionId) {
          completions.set(String(msg.id), msg);
        }
      }
      if (completions.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const completionList = [...completions.values()];
    assert.equal(completionList.length, 1, `expected exactly one complete, got ${JSON.stringify(completionList)}`);
    assert.equal(completionList[0].exitCode, 1);
  } finally {
    await fs.rm(failModeMarkerPath, { force: true });
    ws.close();
  }
});
