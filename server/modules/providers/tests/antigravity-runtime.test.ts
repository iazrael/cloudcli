/**
 * Antigravity Runtime Unit Tests
 *
 * Drives the runtime against a stub `agy` executable (injected via
 * CLOUDCLI_ANTIGRAVITY_PATH) that records its argv and replays canned
 * stream-json events, so permission-mode flag mapping, stream normalization
 * and abort handling are verified without the real CLI.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type {
  NormalizedMessage,
  ProviderCumulativeTokenUsage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

import { AntigravityRuntimeProvider } from '../list/antigravity/antigravity-runtime.provider.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';

// This file exercises the print runtime; pin the fallback explicitly so the
// ACP default flip does not reroute these runs (docs/archive/agyACP运行时_2026-12-22.md).
process.env.CLOUDCLI_ANTIGRAVITY_ACP = '0';

const stubDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-stub-'));
const stubPath = path.join(stubDir, 'agy');
const argsFilePath = path.join(stubDir, 'args.txt');
const stdinFilePath = path.join(stubDir, 'stdin.txt');

const stubScript = `#!/usr/bin/env node
const fs = require('fs');
if (process.argv.includes('--version')) {
  console.log('1.0.0');
  process.exit(0);
}
fs.writeFileSync(process.env.AGY_ARGS_FILE, process.argv.slice(2).join('\\n') + '\\n');
const mode = process.env.AGY_STUB_MODE;
if (mode === 'sleep') {
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === 'fail') {
  console.error('agy: quota exceeded for project');
  process.exit(1);
} else if (mode === 'error-result') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-err', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-err', status: 'ERROR', error: 'model overloaded' } }));
} else if (mode === 'stream-interrupted' || mode === 'stream-interrupted-prefixed') {
  const error = mode === 'stream-interrupted-prefixed'
    ? 'Error: The stream was interrupted. Please continue the task you were working on.'
    : 'The stream was interrupted. Please continue the task you were working on.';
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-interrupted', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-interrupted', status: 'ERROR', error } }));
  // agy exits non-zero after an ERROR result; the degraded path must still
  // resolve the run.
  process.exit(1);
} else if (mode === 'stdin-turn') {
  // Mirrors the real CLI's --input-format stream-json contract: the turn
  // arrives on stdin, and the process only exits once stdin reaches EOF.
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdin += chunk;
    const line = stdin.split('\\n')[0];
    if (stdin.includes('\\n') && !global.__sentTurn) {
      global.__sentTurn = true;
      fs.writeFileSync(process.env.AGY_STDIN_FILE, line + '\\n');
      console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-stdin', init: { cwd: '/tmp' } }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-stdin', status: 'SUCCESS', usage: { total_tokens: 3 } } }));
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else if (mode === 'silent') {
  // Never writes to stdout: the watchdog is the only thing that can end this.
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === 'interrupted-then-done') {
  // agy's interrupted-stream result is not terminal: it keeps working and
  // emits a real result later. Closing stdin on the first one would EOF the
  // CLI before that, so this stub only exits on stdin EOF.
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-resume', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-resume', status: 'ERROR', error: 'The stream was interrupted. Please continue the task you were working on.' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'stub-conv-resume', step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'RESUMED_OK' } }));
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-resume', status: 'SUCCESS', usage: { total_tokens: 5 } } }));
  }, 300);
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else if (mode === 'noisy') {
  console.log('connecting to backend...');
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-noisy', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'stub-conv-noisy', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'OK' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-noisy', status: 'SUCCESS', usage: { total_tokens: 7 } } }));
} else if (mode === 'multi-step-usage') {
  // Real agy shape: each step_update usage is one model call, while the
  // result usage sums all calls of the turn.
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-usage', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'stub-conv-usage', step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 13129, output_tokens: 52, total_tokens: 13181 } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'stub-conv-usage', step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 13593, output_tokens: 1, total_tokens: 13594 } } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-usage', status: 'SUCCESS', usage: { input_tokens: 26722, output_tokens: 53, total_tokens: 26775 } } }));
} else if (mode === 'explosive') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-boom', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'explosive', payload: true }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-boom', status: 'SUCCESS', usage: { total_tokens: 1 } } }));
} else {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'stub-conv-1', init: { cwd: '/tmp' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'stub-conv-1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'OK' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'stub-conv-1', status: 'SUCCESS', usage: { total_tokens: 42 } } }));
}
`;

fsSync.writeFileSync(stubPath, stubScript, { mode: 0o755 });

process.env.CLOUDCLI_ANTIGRAVITY_PATH = stubPath;
process.env.AGY_ARGS_FILE = argsFilePath;
process.env.AGY_STDIN_FILE = stdinFilePath;
delete process.env.AGY_STUB_MODE;

const sessionsProvider = new AntigravitySessionsProvider();

const context: ProviderRuntimeContext = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async () => undefined,
  getProviderModels: async () => ({
    OPTIONS: [
      {
        value: 'gemini-3.7-flash',
        label: 'Gemini 3.7 Flash',
        effort: {
          default: 'high',
          values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          encoding: 'model-suffix',
        },
      },
      {
        value: 'gemini-3.1-pro',
        label: 'Gemini 3.1 Pro',
        effort: {
          default: 'high',
          values: [{ value: 'low' }, { value: 'high' }],
          encoding: 'model-suffix',
        },
      },
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)' },
      { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
    ],
    DEFAULT: 'gemini-3.7-flash',
  }),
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

const readRecordedArgs = async (): Promise<string[]> => {
  const content = await fs.readFile(argsFilePath, 'utf8');
  return content.split('\n').filter((line) => line.length > 0);
};

const waitForArgsFile = async (): Promise<void> => {
  for (let i = 0; i < 100; i += 1) {
    try {
      await fs.access(argsFilePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('stub agy did not record args in time');
};

test('runtime maps permissionMode onto agy flags', async () => {
  const runtime = new AntigravityRuntimeProvider();
  const scenarios: Array<{
    permissionMode?: string;
    expected: string[];
    forbidden: string[];
  }> = [
    { permissionMode: 'acceptEdits', expected: ['--mode', 'accept-edits'], forbidden: ['--dangerously-skip-permissions'] },
    { permissionMode: 'plan', expected: ['--mode', 'plan'], forbidden: ['--dangerously-skip-permissions'] },
    { permissionMode: 'bypassPermissions', expected: ['--dangerously-skip-permissions'], forbidden: ['--mode'] },
    { permissionMode: 'default', expected: [], forbidden: ['--mode', '--dangerously-skip-permissions'] },
  ];

  for (const scenario of scenarios) {
    await fs.rm(argsFilePath, { force: true });
    const { writer } = createWriter();
    await runtime.run(
      'hello',
      { sessionId: `sess-${scenario.permissionMode ?? 'none'}`, permissionMode: scenario.permissionMode },
      writer,
      context,
    );

    const args = await readRecordedArgs();
    for (const flag of scenario.expected) {
      assert.ok(args.includes(flag), `${scenario.permissionMode}: expected ${flag} in ${JSON.stringify(args)}`);
    }
    for (const flag of scenario.forbidden) {
      assert.ok(!args.includes(flag), `${scenario.permissionMode}: ${flag} must not appear in ${JSON.stringify(args)}`);
    }
  }
});

test('runtime delivers the turn over stdin and closes it on the result', async () => {
  // agy's one-shot `-p "<prompt>"` mode shuts the CLI down a few seconds
  // after the root agent goes idle, killing any subagent or backgrounded
  // command it dispatched while still reporting SUCCESS. Holding the turn on
  // stdin under --input-format stream-json is what keeps those tasks alive,
  // so the prompt must never travel as an argv entry again.
  const runtime = new AntigravityRuntimeProvider();
  const { writer } = createWriter();
  const prompt = 'line one\nline two';

  await fs.rm(argsFilePath, { force: true });
  await fs.rm(stdinFilePath, { force: true });
  process.env.AGY_STUB_MODE = 'stdin-turn';
  try {
    // The stub only exits on stdin EOF, so this run resolving at all proves
    // the result event closed stdin.
    await runtime.run(prompt, { sessionId: 'sess-stdin' }, writer, context);
  } finally {
    delete process.env.AGY_STUB_MODE;
  }

  const args = await readRecordedArgs();
  assert.ok(args.includes('-p='), `expected an empty -p in ${JSON.stringify(args)}`);
  const inputFormatIndex = args.indexOf('--input-format');
  assert.notEqual(inputFormatIndex, -1, `expected --input-format in ${JSON.stringify(args)}`);
  assert.equal(args[inputFormatIndex + 1], 'stream-json');
  assert.ok(
    args.every((arg) => !arg.includes('line one')),
    `prompt must not reach argv: ${JSON.stringify(args)}`,
  );

  const delivered = JSON.parse(await fs.readFile(stdinFilePath, 'utf8'));
  assert.equal(delivered.event, 'user');
  // Newlines survive the JSON encoding; the old argv path flattened them.
  assert.equal(delivered.message.content, prompt);
});

test('runtime forces skip-permissions from toolsSettings without duplicates', async () => {
  const runtime = new AntigravityRuntimeProvider();

  await fs.rm(argsFilePath, { force: true });
  const { writer } = createWriter();
  await runtime.run(
    'hello',
    { sessionId: 'sess-skip', permissionMode: 'default', toolsSettings: { skipPermissions: true } },
    writer,
    context,
  );
  let args = await readRecordedArgs();
  assert.equal(args.filter((arg) => arg === '--dangerously-skip-permissions').length, 1);

  // permissionMode bypassPermissions plus the toggle still yields one flag.
  await fs.rm(argsFilePath, { force: true });
  await runtime.run(
    'hello',
    { sessionId: 'sess-skip-2', permissionMode: 'bypassPermissions', toolsSettings: { skipPermissions: true } },
    writer,
    context,
  );
  args = await readRecordedArgs();
  assert.equal(args.filter((arg) => arg === '--dangerously-skip-permissions').length, 1);
});

test('runtime declares the project directory as an explicit agy workspace', async () => {
  const runtime = new AntigravityRuntimeProvider();
  const { writer } = createWriter();
  // Real directories: spawn fails with ENOENT when cwd does not exist.
  const workspaceA = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-a-'));
  const workspaceB = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-b-'));

  // agy's print mode ignores the spawn cwd for its shell tool (it lands in
  // ~/.gemini/antigravity-cli/scratch), so the project must also arrive via
  // --add-dir. The cwd option wins over projectPath, mirroring spawn cwd.
  await fs.rm(argsFilePath, { force: true });
  await runtime.run(
    'hello',
    { sessionId: 'sess-workspace', projectPath: workspaceB, cwd: workspaceA },
    writer,
    context,
  );
  let args = await readRecordedArgs();
  const addDirIndex = args.indexOf('--add-dir');
  assert.notEqual(addDirIndex, -1, `expected --add-dir in ${JSON.stringify(args)}`);
  assert.equal(args[addDirIndex + 1], workspaceA, '--add-dir must carry the explicit cwd');

  await fs.rm(argsFilePath, { force: true });
  await runtime.run('hello', { sessionId: 'sess-workspace-2' }, writer, context);
  args = await readRecordedArgs();
  assert.ok(!args.includes('--add-dir'), 'no workspace flag without an explicit project directory');

  await fs.rm(workspaceA, { recursive: true, force: true });
  await fs.rm(workspaceB, { recursive: true, force: true });
});

test('runtime emits one session_created, stream deltas and a token-bearing complete', async () => {
  const runtime = new AntigravityRuntimeProvider();
  const { messages, writer } = createWriter();

  const result = await runtime.run('hello', { sessionId: 'sess-stream' }, writer, context);

  assert.deepEqual(result, { sessionId: 'stub-conv-1', success: true });
  assert.equal(messages.filter((msg) => msg.kind === 'session_created').length, 1);
  const delta = messages.find((msg) => msg.kind === 'stream_delta');
  assert.equal(delta?.content, 'OK');
  assert.equal(delta?.providerRowKey, 'assistant-step:2');
  const complete = messages.find((msg) => msg.kind === 'complete');
  assert.equal(complete?.tokens, 42);
});

test('token budget tracks the latest model call, not the turn-wide result sum', async () => {
  const runtime = new AntigravityRuntimeProvider();
  const { messages, writer } = createWriter();

  process.env.AGY_STUB_MODE = 'multi-step-usage';
  try {
    await runtime.run('hello', { sessionId: 'sess-usage' }, writer, context);
  } finally {
    delete process.env.AGY_STUB_MODE;
  }

  const budgets = messages
    .filter((msg) => msg.kind === 'status' && msg.text === 'token_budget')
    .map((msg) => (msg.tokenBudget as { used: number }).used);
  // The result frame repeats the last step's context reading; the turn sum
  // (26775) must never appear as the context occupancy.
  assert.deepEqual(budgets, [13181, 13594, 13594]);
});

test('token budget carries the run cumulative and persists it for offline reads', async () => {
  const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-'));
  // The runtime keys the brain directory by the captured native session id.
  fsSync.mkdirSync(path.join(dataDir, 'brain', 'stub-conv-usage'), { recursive: true });
  process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = dataDir;
  process.env.AGY_STUB_MODE = 'multi-step-usage';
  const runtime = new AntigravityRuntimeProvider();
  const { messages, writer } = createWriter();
  try {
    await runtime.run('hello', { sessionId: 'sess-usage' }, writer, context);
  } finally {
    delete process.env.AGY_STUB_MODE;
    delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  }

  type BudgetShape = {
    used: number;
    cumulative?: ProviderCumulativeTokenUsage;
  };
  const budgets = messages
    .filter((msg) => msg.kind === 'status' && msg.text === 'token_budget')
    .map((msg) => msg.tokenBudget as BudgetShape);
  // Steps accumulate the run bill call by call; the result's usage is the
  // authoritative turn total and replaces the accumulation in the final frame.
  assert.deepEqual(budgets.map((budget) => budget.cumulative?.used), [13181, 26775, 26775]);
  assert.deepEqual(budgets.map((budget) => budget.cumulative?.inputTokens), [13129, 26722, 26722]);
  assert.deepEqual(budgets.map((budget) => budget.cumulative?.outputTokens), [52, 53, 53]);

  // The persisted snapshot carries the same cumulative block so `/cost` reads
  // it back after a reload without a transcript pass. The runtime persists
  // without awaiting the write, and `writeFile` truncates before it writes,
  // so the run can resolve while the file is still empty (seen under the full
  // parallel suite as "Unexpected end of JSON input"). Wait for the final
  // snapshot instead of reading once.
  const usageFile = path.join(dataDir, 'brain', 'stub-conv-usage', 'token_usage.json');
  const readPersisted = async (): Promise<BudgetShape | null> => {
    try {
      return JSON.parse(await fs.readFile(usageFile, 'utf8')) as BudgetShape;
    } catch {
      return null;
    }
  };
  let persisted = await readPersisted();
  for (const deadline = Date.now() + 2_000; persisted?.cumulative?.used !== 26775 && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    persisted = await readPersisted();
  }
  assert.ok(persisted, 'token_usage.json holds a snapshot');
  assert.equal(persisted.used, 13594);
  assert.deepEqual(persisted.cumulative, { used: 26775, inputTokens: 26722, outputTokens: 53 });

  await fs.rm(dataDir, { recursive: true, force: true });
});

test('abort resolves the run quietly as aborted', async () => {
  const runtime = new AntigravityRuntimeProvider();
  await fs.rm(argsFilePath, { force: true });
  process.env.AGY_STUB_MODE = 'sleep';

  const { messages, writer } = createWriter();
  try {
    const runPromise = runtime.run('hello', { sessionId: 'sess-abort' }, writer, context);
    await waitForArgsFile();

    assert.equal(await runtime.abort('sess-abort'), true);

    const result = await runPromise;
    // The sleeping stub never emits init, so no provider session id is
    // captured and the resolve falls back to the app session id.
    assert.deepEqual(result, { sessionId: 'sess-abort', success: true, aborted: true });
    assert.equal(messages.some((msg) => msg.kind === 'error'), false);
  } finally {
    delete process.env.AGY_STUB_MODE;
  }
});

test('runtime resolves model selection and reasoning effort into agy arguments', async () => {
  const runtime = new AntigravityRuntimeProvider();

  const scenarios: Array<{
    name: string;
    options: { model?: string; effort?: string };
    expectModel: string;
    expectEffort?: string;
  }> = [
    {
      // Legacy saved sessions still carry suffixed ids: rewrite the suffix to
      // the requested effort and never combine both channels.
      name: 'legacy suffixed id with a conflicting effort rewrites the suffix',
      options: { model: 'gemini-3.7-flash-high', effort: 'medium' },
      expectModel: 'gemini-3.7-flash-medium',
    },
    {
      name: 'legacy suffixed id without an effort keeps its tier',
      options: { model: 'gemini-3.7-flash-low' },
      expectModel: 'gemini-3.7-flash-low',
    },
    {
      name: 'base model with an explicit effort appends the tier',
      options: { model: 'gemini-3.7-flash', effort: 'medium' },
      expectModel: 'gemini-3.7-flash-medium',
    },
    {
      name: 'base model without an effort falls back to the family default tier',
      options: { model: 'gemini-3.7-flash' },
      expectModel: 'gemini-3.7-flash-high',
    },
    {
      // The UI does not offer it, but a stale row can request a tier the
      // family lacks; the default tier keeps the id valid.
      name: 'effort outside the family tiers snaps to the default tier',
      options: { model: 'gemini-3.1-pro', effort: 'medium' },
      expectModel: 'gemini-3.1-pro-high',
    },
    {
      // Same guard for a legacy suffixed id whose tier set has since
      // narrowed: the row's model + effort must not combine into an id agy
      // never offered.
      name: 'legacy suffixed id with an unavailable effort snaps to the default tier',
      options: { model: 'gemini-3.1-pro-high', effort: 'medium' },
      expectModel: 'gemini-3.1-pro-high',
    },
    {
      // Claude passthroughs and the fixed-tier gpt-oss row have no
      // adjustable tiers: a stale effort choice must be dropped and the id
      // must never be rewritten into something agy does not offer.
      name: 'cataloged model without effort support drops a stale effort',
      options: { model: 'claude-sonnet-4-6', effort: 'high' },
      expectModel: 'claude-sonnet-4-6',
    },
    {
      name: 'fixed-tier suffixed model keeps its real id',
      options: { model: 'gpt-oss-120b-medium', effort: 'high' },
      expectModel: 'gpt-oss-120b-medium',
    },
    {
      // agy's own picker writes display labels into settings.json, and a
      // session row poisoned with one must resolve back onto the family —
      // never spawn the label verbatim with --effort, which the CLI rejects.
      name: 'display label from a poisoned session row resolves to the family tier',
      options: { model: 'Gemini 3.7 Flash (Medium)', effort: 'medium' },
      expectModel: 'gemini-3.7-flash-medium',
    },
    {
      // The label's own tier is the intent recorded by agy's picker; it
      // applies when the session has no explicit effort choice.
      name: 'display label without a recorded effort keeps its label tier',
      options: { model: 'Gemini 3.7 Flash (Low)' },
      expectModel: 'gemini-3.7-flash-low',
    },
    {
      // Non-family rows (no effort config) must spawn their real catalog id
      // too — agy knows no model by its display label.
      name: 'non-family display label spawns its catalog id',
      options: { model: 'Claude Sonnet 4.6 (Thinking)', effort: 'high' },
      expectModel: 'claude-sonnet-4-6',
    },
    {
      name: 'unknown custom model keeps its id and uses --effort',
      options: { model: 'my-custom-gpt', effort: 'low' },
      expectModel: 'my-custom-gpt',
      expectEffort: 'low',
    },
  ];

  for (const scenario of scenarios) {
    await fs.rm(argsFilePath, { force: true });
    const { writer } = createWriter();
    await runtime.run('hello', { sessionId: `sess-effort-${scenario.name}`, ...scenario.options }, writer, context);

    const args = await readRecordedArgs();
    const modelIndex = args.indexOf('--model');
    assert.ok(modelIndex !== -1, `${scenario.name}: expected --model in ${JSON.stringify(args)}`);
    assert.equal(args[modelIndex + 1], scenario.expectModel, scenario.name);
    if (scenario.expectEffort) {
      const effortIndex = args.indexOf('--effort');
      assert.ok(effortIndex !== -1, `${scenario.name}: expected --effort in ${JSON.stringify(args)}`);
      assert.equal(args[effortIndex + 1], scenario.expectEffort, scenario.name);
    } else {
      assert.ok(!args.includes('--effort'), `${scenario.name}: --effort must not appear in ${JSON.stringify(args)}`);
    }
  }
});

test('runtime degrades to flag-based effort when the catalog lookup fails', async () => {
  const runtime = new AntigravityRuntimeProvider();
  const brokenContext: ProviderRuntimeContext = {
    ...context,
    getProviderModels: async () => {
      throw new Error('catalog unavailable');
    },
  };

  await fs.rm(argsFilePath, { force: true });
  const { writer } = createWriter();
  await runtime.run('hello', { sessionId: 'sess-effort-catalog-down', model: 'gemini-3.7-flash', effort: 'medium' }, writer, brokenContext);

  const args = await readRecordedArgs();
  const modelIndex = args.indexOf('--model');
  assert.equal(args[modelIndex + 1], 'gemini-3.7-flash');
  const effortIndex = args.indexOf('--effort');
  assert.ok(effortIndex !== -1, `expected --effort fallback in ${JSON.stringify(args)}`);
  assert.equal(args[effortIndex + 1], 'medium');
});


test('runtime surfaces stderr from a failed run as an error message', async () => {
  const runtime = new AntigravityRuntimeProvider();
  await fs.rm(argsFilePath, { force: true });
  process.env.AGY_STUB_MODE = 'fail';
  try {
    const { messages, writer } = createWriter();
    await assert.rejects(
      runtime.run('hello', { sessionId: 'sess-stderr' }, writer, context),
      /quota exceeded/,
      'the rejection reason must carry the stderr tail',
    );

    const error = messages.find((msg) => msg.kind === 'error');
    assert.ok(error, 'an error message must reach the writer');
    assert.match(String(error?.content), /quota exceeded/);
    const complete = messages.find((msg) => msg.kind === 'complete');
    assert.equal(complete?.exitCode, 1);
  } finally {
    delete process.env.AGY_STUB_MODE;
  }
});

test('runtime reports provider error results even with a zero exit code', async () => {
  const runtime = new AntigravityRuntimeProvider();
  await fs.rm(argsFilePath, { force: true });
  process.env.AGY_STUB_MODE = 'error-result';
  try {
    const { messages, writer } = createWriter();
    const result = await runtime.run('hello', { sessionId: 'sess-err-result' }, writer, context);

    const error = messages.find((msg) => msg.kind === 'error');
    assert.ok(error, 'an ERROR result must surface an error message');
    assert.equal(error?.content, 'model overloaded');
    const complete = messages.find((msg) => msg.kind === 'complete');
    assert.equal(complete?.exitCode, 1);
    assert.deepEqual(result, { sessionId: 'stub-conv-err', success: true });
  } finally {
    delete process.env.AGY_STUB_MODE;
  }
});

test('runtime degrades agy interrupted-stream notices to a quiet task notification', async () => {
  const runtime = new AntigravityRuntimeProvider();

  for (const mode of ['stream-interrupted', 'stream-interrupted-prefixed'] as const) {
    await fs.rm(argsFilePath, { force: true });
    process.env.AGY_STUB_MODE = mode;
    try {
      const { messages, writer } = createWriter();
      // The stub exits 1 after the ERROR result; the degraded path must
      // resolve the run instead of rejecting.
      const result = await runtime.run('hello', { sessionId: `sess-${mode}` }, writer, context);
      assert.deepEqual(result, { sessionId: 'stub-conv-interrupted', success: true }, mode);

      assert.equal(
        messages.some((msg) => msg.kind === 'error'),
        false,
        `${mode}: the notice must not surface as an error row`,
      );
      const notice = messages.find((msg) => msg.kind === 'task_notification');
      assert.ok(notice, `${mode}: a task notification must reach the writer`);
      assert.equal(notice?.summary, '会话中断，已自动重试');
      assert.equal(notice?.summaryKey, 'taskNotices.sessionInterruptedRetried');
      assert.equal(notice?.status, 'interrupted');
      const complete = messages.find((msg) => msg.kind === 'complete');
      assert.equal(complete?.exitCode, 0, mode);
    } finally {
      delete process.env.AGY_STUB_MODE;
    }
  }
});

test('runtime keeps plain-text stdout as stream deltas', async () => {
  const runtime = new AntigravityRuntimeProvider();
  await fs.rm(argsFilePath, { force: true });
  process.env.AGY_STUB_MODE = 'noisy';
  try {
    const { messages, writer } = createWriter();
    await runtime.run('hello', { sessionId: 'sess-noisy' }, writer, context);

    const delta = messages.find((msg) => msg.kind === 'stream_delta');
    assert.equal(delta?.content, 'connecting to backend...');
    assert.equal(messages.some((msg) => msg.kind === 'error'), false);
  } finally {
    delete process.env.AGY_STUB_MODE;
  }
});

test('runtime reports normalization failures as errors instead of raw text', async () => {
  const runtime = new AntigravityRuntimeProvider();
  await fs.rm(argsFilePath, { force: true });
  process.env.AGY_STUB_MODE = 'explosive';
  try {
    const throwingContext: ProviderRuntimeContext = {
      ...context,
      normalizeMessage: (raw, sessionId) => {
        const record = readObjectRecord(raw);
        if (record?.event === 'explosive') {
          throw new Error('norm boom');
        }
        return context.normalizeMessage(raw, sessionId);
      },
    };
    const { messages, writer } = createWriter();
    await runtime.run('hello', { sessionId: 'sess-explosive' }, writer, throwingContext);

    const error = messages.find((msg) => msg.kind === 'error');
    assert.ok(error, 'a normalization failure must surface an error message');
    assert.match(String(error?.content), /norm boom/);
    // The raw JSON line must NOT be forwarded as assistant text.
    assert.equal(
      messages.some((msg) => msg.kind === 'stream_delta' && String(msg.content).includes('explosive')),
      false,
    );
  } finally {
    delete process.env.AGY_STUB_MODE;
  }
});

test('a run that stops producing output is terminated by the watchdog', async () => {
  // stdin is held open until the result event and agy is never given a turn
  // limit of its own, so without a server-side watchdog a CLI that never
  // reports a result would hang this promise, the child process and the
  // session's "processing" state forever.
  const runtime = new AntigravityRuntimeProvider();
  const { messages, writer } = createWriter();

  process.env.AGY_STUB_MODE = 'silent';
  try {
    await assert.rejects(
      runtime.run('hello', { sessionId: 'sess-watchdog', idleTimeout: '300ms' }, writer, context),
      /produced no output for 300ms/,
      'a silent run must be terminated and reported, not left hanging',
    );
  } finally {
    delete process.env.AGY_STUB_MODE;
  }

  // The user has to learn why the run stopped, so the timeout reaches the
  // transcript rather than only the server log.
  assert.ok(
    messages.some((msg) => msg.kind === 'error' && String(msg.content).includes('produced no output')),
    'the watchdog timeout must surface as an error row',
  );
  assert.ok(messages.some((msg) => msg.kind === 'complete'), 'the run must still complete');
});

test('an interrupted-stream result keeps stdin open so the resumed turn finishes', async () => {
  // agy answers a broken backend stream with an ERROR result and then resumes
  // the turn itself. Treating that result as terminal and closing stdin would
  // EOF the CLI mid-task — the same "async work silently killed" failure the
  // stdin handover exists to prevent.
  const runtime = new AntigravityRuntimeProvider();
  const { messages, writer } = createWriter();

  process.env.AGY_STUB_MODE = 'interrupted-then-done';
  try {
    await runtime.run('hello', { sessionId: 'sess-resume', idleTimeout: '30s' }, writer, context);
  } finally {
    delete process.env.AGY_STUB_MODE;
  }

  assert.ok(
    JSON.stringify(messages).includes('RESUMED_OK'),
    'the post-interruption output must still reach the client',
  );
  assert.ok(
    messages.some((msg) => msg.kind === 'task_notification'),
    'the interruption itself is still reported as a quiet notice',
  );
  const resumedAt = messages.findIndex((msg) => JSON.stringify(msg).includes('RESUMED_OK'));
  const completes = messages.filter((msg) => msg.kind === 'complete');
  assert.equal(completes.length, 1);
  assert.ok(messages.indexOf(completes[0]) > resumedAt, 'the client must not see the turn end while agy resumes it');
});

test('runtime never caps the turn with --print-timeout', async () => {
  // agy's --print-timeout ends a long turn with a fake SUCCESS result while its
  // subagents still run; the run then closes stdin and agy kills them. Its
  // default (0) waits for the turn, and the idle watchdog bounds hangs instead.
  const runtime = new AntigravityRuntimeProvider();
  for (const options of [{ sessionId: 'sess-timeout-default' }, { sessionId: 'sess-timeout-idle', idleTimeout: '45m' }]) {
    await fs.rm(argsFilePath, { force: true });
    const { writer } = createWriter();
    await runtime.run('hello', options, writer, context);
    const args = await readRecordedArgs();
    assert.equal(args.includes('--print-timeout'), false, `unexpected --print-timeout in ${JSON.stringify(args)}`);
  }
});
