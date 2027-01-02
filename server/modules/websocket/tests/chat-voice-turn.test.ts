import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';

import { chatRunRegistry } from '../services/chat-run-registry.service.js';
import { connectedClients } from '../services/websocket-state.service.js';
import {
  handleChatConnection, setExecutionSessionHook, submitInteractiveVoiceTurn, validateInteractiveVoiceTurn,
  type ProviderRuntimeGateway,
} from '../services/chat-websocket.service.js';

const sessionId = 'voice-test-session';

async function fixture(runTest: (userId: number, directory: string) => Promise<void>) {
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-chat-voice-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  try {
    const userId = Number(userDb.createUser('voice-test', 'unused').id);
    sessionsDb.createAppSession(sessionId, 'claude', directory);
    await runTest(userId, directory);
  } finally {
    setExecutionSessionHook(null);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

function gateway(run: ProviderRuntimeGateway['run'], acceptance = false): ProviderRuntimeGateway {
  return {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    isBackgroundWorkPending: () => false,
    getActiveBackgroundTasks: () => [],
    hasSessionWork: () => false,
    getPendingApprovalsForSession: () => [],
    supportsInputAcceptance: () => acceptance,
    run,
  } as unknown as ProviderRuntimeGateway;
}

async function waitForRunToEnd() {
  for (let count = 0; count < 200; count++) {
    if (chatRunRegistry.getRun(sessionId)?.status !== 'running') return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Run did not settle');
}

test('voice shares the ordinary interactive runtime entry, strips attachments, and acknowledges before a long run completes', async () => {
  await fixture(async (userId, directory) => {
    let permitCalls = 0;
    let runCalls = 0;
    let hookCalls = 0;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const runtime = gateway(async (_provider, command, options) => {
      runCalls++;
      assert.equal(permitCalls, 1, 'durable launch grant precedes provider invocation');
      assert.equal(command, 'hello world');
      assert.equal(options.cwd, directory);
      assert.equal(options.projectPath, directory);
      assert.deepEqual(options.attachments, []);
      assert.equal(options.permissionMode, 'default');
      assert.equal(options.skipPermissions, false);
      assert.equal(options.interruptActiveRun, undefined);
      assert.equal(options.interactiveVoice, undefined);
      await waiting;
    });
    const deps = { runtime };
    setExecutionSessionHook(async () => {
      hookCalls++;
      return { settle: async () => {} };
    });
    const validate = await validateInteractiveVoiceTurn({
      userId, sessionId, options: {
        cwd: '/untrusted', attachments: [{ path: '/secret' }], interruptActiveRun: true,
        permissionMode: 'default', skipPermissions: true,
      },
    }, deps);
    assert.ok(validate.allowed);
    let confirmed: string | undefined;
    const first = await submitInteractiveVoiceTurn({
      onLaunchAccepted: id => { confirmed = id; },
      userId, sessionId, content: 'hello world', ...validate,
      onBeforeEngineLaunch: ({ runId, appSessionId }) => {
        permitCalls++;
        assert.equal(appSessionId, sessionId);
        assert.equal(chatRunRegistry.getRun(sessionId)?.runId, runId);
        return true;
      },
    }, deps);
    assert.ok(first.accepted && first.runId);
    assert.equal(confirmed, first.runId);
    assert.equal(runCalls, 1);
    assert.equal(hookCalls, 1);
    assert.equal(chatRunRegistry.getRun(sessionId)?.status, 'running');

    const duplicate = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'hello world', ...validate, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(duplicate.accepted, false);
    // Ordinary text is blocked by the same active-run reservation.
    const ws = Object.assign(new EventEmitter(), { readyState: 1, send: () => {}, close: () => {} });
    handleChatConnection(ws as never, { user: { id: userId } } as never, deps);
    ws.emit('message', JSON.stringify({ type: 'chat.send', content: 'normal text', sessionId }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(runCalls, 1);
    release();
    await waitForRunToEnd();
  });
});

test('launch claim denial, archived session, deactivated user and slash transcript never invoke the runtime', async () => {
  await fixture(async (userId) => {
    let runCalls = 0;
    const deps = { runtime: gateway(async () => { runCalls++; }) };
    const validate = await validateInteractiveVoiceTurn({ userId, sessionId }, deps);
    assert.ok(validate.allowed);
    const common = { userId, sessionId, ...validate, onBeforeEngineLaunch: () => true };
    const denied = await submitInteractiveVoiceTurn({ ...common, content: 'hello', onBeforeEngineLaunch: () => false }, deps);
    assert.equal(denied.accepted, false);
    assert.equal(denied.uncertain, false);
    const slash = await submitInteractiveVoiceTurn({ ...common, content: '/clear' }, deps);
    assert.equal(slash.accepted, false);
    assert.equal(slash.reason, 'command_not_supported');
    sessionsDb.updateSessionIsArchived(sessionId, true);
    const archived = await submitInteractiveVoiceTurn({ ...common, content: 'hello' }, deps);
    assert.equal(archived.accepted, false);
    assert.equal(archived.reason, 'target_rejected');
    sessionsDb.updateSessionIsArchived(sessionId, false);
    getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    const expired = await submitInteractiveVoiceTurn({ ...common, content: 'hello' }, deps);
    assert.equal(expired.accepted, false);
    assert.equal(expired.reason, 'authorization_expired');
    assert.equal(runCalls, 0);
  });
});

test('the submitted message keeps composer spacing while validation reads the trimmed text', async () => {
  await fixture(async (userId) => {
    let launched: string | undefined;
    const deps = { runtime: gateway(async (_provider, command) => { launched = command; }) };
    const validate = await validateInteractiveVoiceTurn({ userId, sessionId }, deps);
    assert.ok(validate.allowed);
    // A merged draft's first-line indentation must survive into the launched prompt.
    const indented = await submitInteractiveVoiceTurn({
      userId, sessionId, content: '    缩进草稿\n转写内容', ...validate, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.ok(indented.accepted);
    await waitForRunToEnd();
    assert.equal(launched, '    缩进草稿\n转写内容');
    // Slash detection still reads the normalized text, not the raw bytes.
    const paddedSlash = await submitInteractiveVoiceTurn({
      userId, sessionId, content: '   /clear', ...validate, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(paddedSlash.accepted, false);
    assert.equal(paddedSlash.reason, 'command_not_supported');
    // Pure-whitespace content is still rejected as empty.
    const blank = await submitInteractiveVoiceTurn({
      userId, sessionId, content: '   \n  ', ...validate, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(blank.accepted, false);
    assert.equal(blank.reason, 'empty_audio');
  });
});

test('voice allows drafts starting with absolute file paths and rejects only known commands and skills per provider', async () => {
  await fixture(async (userId, directory) => {
    const launched: Array<{ provider: string; command: string }> = [];
    const deps = {
      runtime: gateway(async (provider, command) => {
        launched.push({ provider, command });
      }),
    };
    const agySession = 'voice-agy-session';
    const codexSession = 'voice-codex-cmd-session';
    sessionsDb.createAppSession(agySession, 'antigravity', directory);
    sessionsDb.createAppSession(codexSession, 'codex', directory);

    // Register a workspace skill and a custom Markdown command in this temp project.
    const skillDir = path.join(directory, '.agents', 'skills', 'voice-skill-guard');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: voice-skill-guard\ndescription: test\n---\n');
    const customCmdDir = path.join(directory, '.claude', 'commands');
    await mkdir(customCmdDir, { recursive: true });
    await writeFile(path.join(customCmdDir, 'voice-custom-guard.md'), '# Custom guard\n');

    const agyValid = await validateInteractiveVoiceTurn({ userId, sessionId: agySession }, deps);
    assert.ok(agyValid.allowed);
    const codexValid = await validateInteractiveVoiceTurn({ userId, sessionId: codexSession }, deps);
    assert.ok(codexValid.allowed);

    const waitForSession = async (id: string) => {
      for (let count = 0; count < 200; count++) {
        if (chatRunRegistry.getRun(id)?.status !== 'running') return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.fail(`Run for ${id} did not settle`);
    };

    // Absolute file path followed by dictated text is ordinary message content, not a slash command.
    const pathPrompt = '/Volumes/Extenal/VideoWorkspaces/第12期/策划/导演分镜.md \n这里的分镜文案我怎么看不到？';
    const pathAccepted = await submitInteractiveVoiceTurn({
      userId, sessionId: agySession, content: pathPrompt, ...agyValid, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(pathAccepted.accepted, true);
    await waitForSession(agySession);
    assert.equal(launched.at(-1)?.command, pathPrompt);

    // Provider-specific native commands: /goal is native on Antigravity, but ordinary text on Codex.
    const agyGoal = await submitInteractiveVoiceTurn({
      userId, sessionId: agySession, content: '/goal 跑完测试', ...agyValid, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(agyGoal.accepted, false);
    assert.equal(agyGoal.reason, 'command_not_supported');

    const codexGoal = await submitInteractiveVoiceTurn({
      userId, sessionId: codexSession, content: '/goal 跑完测试', ...codexValid, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(codexGoal.accepted, true);
    await waitForSession(codexSession);

    // Engine capability commands (/compact, /btw), discovered skills, and custom commands are all blocked.
    for (const blocked of ['/compact 保留要点', '/btw 这是什么', '/voice-skill-guard', '/voice-custom-guard']) {
      const rejected = await submitInteractiveVoiceTurn({
        userId, sessionId: agySession, content: blocked, ...agyValid, onBeforeEngineLaunch: () => true,
      }, deps);
      assert.equal(rejected.accepted, false, blocked);
      assert.equal(rejected.reason, 'command_not_supported', blocked);
    }

    // Codex skills use the `$` prefix and are also blocked when discovered in the workspace.
    const codexSkill = await submitInteractiveVoiceTurn({
      userId, sessionId: codexSession, content: '$voice-skill-guard run', ...codexValid, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(codexSkill.accepted, false);
    assert.equal(codexSkill.reason, 'command_not_supported');

    // Oversized combined content returns a dedicated protocol code instead of target_rejected.
    const oversized = await submitInteractiveVoiceTurn({
      userId, sessionId: agySession, content: 'a'.repeat(32_769), ...agyValid, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(oversized.accepted, false);
    assert.equal(oversized.reason, 'message_too_long');
  });
});

test('archive during async execution hook is checked again at the engine gate', async () => {
  await fixture(async (userId) => {
    let claims = 0;
    let runCalls = 0;
    const deps = { runtime: gateway(async () => { runCalls++; }) };
    const validate = await validateInteractiveVoiceTurn({ userId, sessionId }, deps);
    assert.ok(validate.allowed);
    setExecutionSessionHook(async () => {
      sessionsDb.updateSessionIsArchived(sessionId, true);
      return null;
    });
    const result = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'hello', ...validate,
      onBeforeEngineLaunch: () => { claims++; return true; },
    }, deps);
    assert.equal(result.accepted, false);
    assert.equal(claims, 0);
    assert.equal(runCalls, 0);
  });
});

test('an acceptance-aware provider confirms consumption; a crash before acceptance is uncertain and not auto-retried', async () => {
  await fixture(async (userId) => {
    let calls = 0;
    const deps = { runtime: gateway(async () => { calls++; throw new Error('fixture failure'); }, true) };
    const validate = await validateInteractiveVoiceTurn({ userId, sessionId }, deps);
    assert.ok(validate.allowed);
    const result = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'hello', ...validate, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(result.accepted, false);
    assert.equal(result.uncertain, true);
    assert.ok(result.runId);
    assert.equal(calls, 1);
  });
});

test('persisted Codex question cards reject voice before and after a recording, and answers unlock it', async () => {
  await fixture(async (userId, directory) => {
    const codexSession = 'codex-persisted-question';
    const transcriptPath = path.join(directory, 'rollout.jsonl');
    const questionId = JSON.stringify(['request_user_input_async', 'question-item', 0]);
    const base = [
      { type: 'session_meta', payload: { id: codexSession, cwd: directory } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1',
        item: { type: 'UserMessage', id: 'user-1', content: [{ type: 'text', text: 'ask me a question' }] } } },
    ];
    const question = { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1',
      item: { type: 'AgentMessage', id: 'question-item',
        content: [{ type: 'Text', text: 'Which environment?\n- Staging' }],
        phase: 'final_answer', delivery: 'async', questions: [{ title: 'Which environment?', options: ['Staging'] }] } } };
    const answerText = `<send_user_message_question_reply>\n${JSON.stringify([{ answer: 'Staging', question: 'Which environment?', questionItemId: questionId }])}\n</send_user_message_question_reply>`;
    const answer = { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-2',
      item: { type: 'UserMessage', id: 'user-2', content: [{ type: 'text', text: answerText }] } } };
    await writeFile(transcriptPath, base.map((row) => JSON.stringify(row)).join('\n') + '\n');
    sessionsDb.createSession(codexSession, 'codex', directory, 'Question test', new Date().toISOString(), new Date().toISOString(), transcriptPath);
    let calls = 0;
    const deps = { runtime: gateway(async () => { calls++; }) };
    const start = await validateInteractiveVoiceTurn({ userId, sessionId: codexSession }, deps);
    assert.ok(start.allowed, 'plain persisted history allows recording');
    await appendFile(transcriptPath, JSON.stringify(question) + '\n');
    const stop = await submitInteractiveVoiceTurn({
      userId, sessionId: codexSession, content: 'ordinary message', ...start, onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(stop.accepted, false, 'a question arrived during recording');
    assert.match(stop.reason ?? '', /unanswered/);
    const rejected = await validateInteractiveVoiceTurn({ userId, sessionId: codexSession }, deps);
    assert.equal(rejected.allowed, false);
    assert.equal(calls, 0);
    await appendFile(transcriptPath, JSON.stringify(answer) + '\n');
    const unlocked = await validateInteractiveVoiceTurn({ userId, sessionId: codexSession }, deps);
    assert.ok(unlocked.allowed, 'a real normalized answer unlocks voice');
  });
});

test('accepted voice turns broadcast an authoritative user message over the chat channel and record it for replay', async () => {
  await fixture(async (userId) => {
    const received: Array<Record<string, unknown>> = [];
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (raw: string) => { received.push(JSON.parse(raw) as Record<string, unknown>); },
      close: () => {},
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const deps = {
      runtime: gateway(async (_provider, _command, options) => {
        // Before SDK consumes the input, no voice user message has been emitted.
        assert.equal(received.some((m) => m.kind === 'text' && m.role === 'user'), false);
        (options.onInputAccepted as (() => void) | undefined)?.();
        await waiting;
      }, true),
    };
    handleChatConnection(ws as never, { user: { id: userId } } as never, deps);
    ws.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId }] }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const validated = await validateInteractiveVoiceTurn({ userId, sessionId }, deps);
    assert.ok(validated.allowed);
    const result = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'check the test suite', ...validated,
      onBeforeEngineLaunch: () => true,
    }, deps);
    assert.ok(result.accepted && result.runId);

    const userFrames = received.filter((m) => m.kind === 'text' && m.role === 'user');
    assert.equal(userFrames.length, 1);
    assert.equal(userFrames[0].id, `local_voice_${result.runId}`);
    assert.equal(userFrames[0].content, 'check the test suite');
    assert.equal(userFrames[0].sessionId, sessionId);

    const runEvents = chatRunRegistry.getRun(sessionId)?.events ?? [];
    assert.ok(
      runEvents.some((event) => event.id === `local_voice_${result.runId}` && event.role === 'user' && event.content === 'check the test suite'),
      'voice user prompt must be recorded in the active run replay buffer',
    );

    release();
    await waitForRunToEnd();
  });
});

test('gateway-accepted voice turns also broadcast the user message and do not emit when launch is denied', async () => {
  await fixture(async (userId) => {
    const received: Array<Record<string, unknown>> = [];
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (raw: string) => { received.push(JSON.parse(raw) as Record<string, unknown>); },
      close: () => {},
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const deps = { runtime: gateway(async () => { await waiting; }, false) };
    handleChatConnection(ws as never, { user: { id: userId } } as never, deps);
    ws.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId }] }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const validated = await validateInteractiveVoiceTurn({ userId, sessionId }, deps);
    assert.ok(validated.allowed);
    const denied = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'should not appear', ...validated,
      onBeforeEngineLaunch: () => false,
    }, deps);
    assert.equal(denied.accepted, false);
    assert.equal(received.some((m) => m.kind === 'text' && m.role === 'user'), false);

    const accepted = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'spoken via gateway', ...validated,
      onBeforeEngineLaunch: () => true,
    }, deps);
    assert.ok(accepted.accepted && accepted.runId);
    const userFrames = received.filter((m) => m.kind === 'text' && m.role === 'user');
    assert.equal(userFrames.length, 1);
    assert.equal(userFrames[0].id, `local_voice_${accepted.runId}`);
    assert.equal(userFrames[0].content, 'spoken via gateway');

    release();
    await waitForRunToEnd();
  });
});

test('voice turn validates and forwards uploaded attachments while stripping paths outside the upload store and echoing attachments on the live user frame', async () => {
  await fixture(async (userId) => {
    const received: Array<Record<string, unknown>> = [];
    const frames: Array<Record<string, unknown>> = [];
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (raw: string) => { frames.push(JSON.parse(raw) as Record<string, unknown>); },
      close: () => {},
    });
    const deps = {
      runtime: gateway(async (_provider, _command, options) => {
        received.push(options as Record<string, unknown>);
      }, false),
    };
    handleChatConnection(ws as never, { user: { id: userId } } as never, deps);
    ws.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId }] }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const stripped = await validateInteractiveVoiceTurn({
      userId,
      sessionId,
      options: { attachments: [{ path: '../../etc/passwd', name: 'passwd', mimeType: 'text/plain' }] },
    }, deps);
    assert.ok(stripped.allowed);
    assert.equal(stripped.options.attachments, undefined);

    const validated = await validateInteractiveVoiceTurn({
      userId,
      sessionId,
      options: { attachments: [{ path: 'voice-test-image.png', name: 'shot.png', mimeType: 'image/png' }] },
    }, deps);
    assert.ok(validated.allowed);
    assert.equal(Array.isArray(validated.options.attachments), true);
    assert.equal((validated.options.attachments as Array<{ path: string }>)[0].path, 'voice-test-image.png');

    const accepted = await submitInteractiveVoiceTurn({
      userId, sessionId, content: 'check this image', ...validated,
      onBeforeEngineLaunch: () => true,
    }, deps);
    assert.equal(accepted.accepted, true);
    await waitForRunToEnd();
    assert.equal(received.length, 1);
    assert.equal(Array.isArray(received[0].attachments), true);
    assert.equal((received[0].attachments as Array<{ path: string }>)[0].path, 'voice-test-image.png');

    const userFrame = frames.find((m) => m.id === `local_voice_${accepted.runId}`);
    assert.ok(userFrame, 'expected live local_voice user frame');
    assert.deepEqual(userFrame.images, [{ path: '/api/assets/images/voice-test-image.png', name: 'shot.png' }]);
  });
});
