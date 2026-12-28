import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { WebSocket } from 'ws';

import {
  closeConnection,
  initializeDatabase,
  notificationPreferencesDb,
  sessionTurnFailuresDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';

import {
  registerDesktopNotificationClient,
  unregisterDesktopNotificationClient,
} from '../services/desktop-notification-clients.service.js';
import {
  buildNotificationPayload,
  notifyRunFailed,
  notifyRunStopped,
} from '../services/notification-orchestrator.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'notification-orchestrator-'));
  const databasePath = path.join(temporaryDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('notification payload uses the app session id for a provider session id', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-1', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-session-1', 'claude-native-1');

    const payload = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'claude-native-1',
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed' },
    });

    assert.equal(payload.data.sessionId, 'app-session-1');
    assert.match(payload.data.tag, /app-session-1/);
  });
});

test('notification payload prefers the current stored session title over a stale snapshot', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-renamed', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-session-renamed', 'claude-native-renamed');
    sessionsDb.applySessionTitle({
      sessionId: 'app-session-renamed',
      name: '新标题',
      source: 'user',
      caller: 'user-rename',
    });

    const fromAppId = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'app-session-renamed',
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed', sessionName: '旧标题' },
    });
    assert.equal(fromAppId.title, '新标题');
    assert.equal(fromAppId.data.sessionName, '新标题');

    const fromProviderId = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'claude-native-renamed',
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName: 'Bash', toolInput: { command: 'ls' }, sessionName: '旧标题' },
    });
    assert.equal(fromProviderId.title, '新标题');
    assert.equal(fromProviderId.data.sessionName, '新标题');
  });
});

test('notification payload falls back to event sessionName when no stored title exists', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-untitled', 'claude', '/workspace/demo');

    const untitled = buildNotificationPayload({
      provider: 'claude',
      sessionId: 'app-session-untitled',
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed', sessionName: '首条消息摘要' },
    });
    assert.equal(untitled.title, '首条消息摘要');
    assert.equal(untitled.data.sessionName, '首条消息摘要');

    const systemEvent = buildNotificationPayload({
      provider: 'system',
      sessionId: null,
      kind: 'info',
      code: 'agent.notification',
      meta: { message: 'hello', sessionName: '系统通知标题' },
    });
    assert.equal(systemEvent.title, '系统通知标题');
    assert.equal(systemEvent.data.sessionName, '系统通知标题');
  });
});

test('a failed run persists its final error under the app session id for history readers', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-2', 'antigravity', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-session-2', 'agy-native-9');

    // userId null keeps the delivery channels out of the test; persistence
    // happens before any preference gate because it is data, not a push.
    notifyRunFailed({
      userId: null,
      provider: 'antigravity',
      sessionId: 'agy-native-9',
      error: 'Our servers are experiencing high traffic right now.',
    });

    assert.deepEqual(sessionTurnFailuresDb.getTurnFailure('app-session-2'), {
      provider: 'antigravity',
      errorText: 'Our servers are experiencing high traffic right now.',
      failedAt: sessionTurnFailuresDb.getTurnFailure('app-session-2')?.failedAt,
    });
    // The overlay orders this stamp against engine transcript timestamps, so
    // it must be a parseable ISO instant, not SQLite's naive CURRENT_TIMESTAMP.
    const storedFailedAt = sessionTurnFailuresDb.getTurnFailure('app-session-2')?.failedAt ?? '';
    assert.notEqual(Date.parse(storedFailedAt), NaN);
    assert.match(storedFailedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });
});

test('a failed run without a resolvable app session persists nothing', async () => {
  await withIsolatedDatabase(() => {
    notifyRunFailed({
      userId: null,
      provider: 'antigravity',
      sessionId: 'no-such-session-anywhere',
      error: 'boom',
    });
    assert.equal(sessionTurnFailuresDb.getTurnFailure('no-such-session-anywhere'), null);
  });
});

test('a question.asked payload carries the question titles as the body', () => {
  // No sessionId: the payload builder resolves session names through the
  // database, and a question push needs none beyond the push title.
  const single = buildNotificationPayload({
    provider: 'codex',
    sessionId: null,
    kind: 'action_required',
    code: 'question.asked',
    meta: { questions: [{ id: '["request_user_input_async","item-1",0]', title: '先更新依赖还是先改配置？' }] },
  });
  assert.equal(single.body, 'Codex: 先更新依赖还是先改配置？');
  assert.equal(single.data.code, 'question.asked');
  assert.equal(single.data.tag, 'codex:none:question.asked');

  const multiple = buildNotificationPayload({
    provider: 'codex',
    sessionId: null,
    kind: 'action_required',
    code: 'question.asked',
    meta: {
      questions: [
        { id: '["request_user_input_async","item-2",0]', title: '第一个问题？' },
        { id: '["request_user_input_async","item-2",1]', title: '第二个问题？' },
        { id: '["request_user_input_async","item-2",2]', title: '第三个问题？' },
      ],
    },
  });
  assert.equal(multiple.body, 'Codex: 第一个问题？ (+2 more)');
});

test('a question.asked payload truncates a model-written title to the push body cap', () => {
  const longTitle = '请确认'.repeat(200); // 1000 chars, far past the 160-char body cap
  const payload = buildNotificationPayload({
    provider: 'codex',
    sessionId: null,
    kind: 'action_required',
    code: 'question.asked',
    meta: { questions: [{ id: 'q-long', title: longTitle }] },
  });
  // The reply-preview cap keeps the push under the web-push protocol limit;
  // 160 chars = 53 full "请确认" reps plus one leading char.
  assert.equal(payload.body, `Codex: ${'请确认'.repeat(53)}请…`);
  assert.ok(payload.body.length < 200);
});

test('a question.asked payload without usable titles falls back to the generic wording', () => {
  const empty = buildNotificationPayload({
    provider: 'codex',
    sessionId: null,
    kind: 'action_required',
    code: 'question.asked',
    meta: {},
  });
  assert.equal(empty.body, 'Codex: Action Required: A question needs your answer');

  const untitled = buildNotificationPayload({
    provider: 'codex',
    sessionId: null,
    kind: 'action_required',
    code: 'question.asked',
    meta: { questions: [{ id: 'q1', title: '   ' }, 'not-an-object'] },
  });
  assert.equal(untitled.body, 'Codex: Action Required: A question needs your answer');
});

test('a permission.required payload summarizes tool input cleanly without a provider prefix', () => {
  const bash = buildNotificationPayload({
    provider: 'zcode',
    sessionId: null,
    kind: 'action_required',
    code: 'permission.required',
    meta: { toolName: 'Bash', toolInput: { command: 'npm test\n--watch=false' } },
  });
  assert.equal(bash.body, '请求执行：npm test --watch=false');
  assert.equal(bash.data.code, 'permission.required');

  const edit = buildNotificationPayload({
    provider: 'zcode',
    sessionId: null,
    kind: 'action_required',
    code: 'permission.required',
    meta: { toolName: 'Edit', toolInput: { file_path: '/Users/azrael/workspaces/cloudcli/server/modules/execution/execution-kernel.service.ts' } },
  });
  assert.equal(edit.body, '请求编辑：…/execution/execution-kernel.service.ts');

  const mcp = buildNotificationPayload({
    provider: 'claude',
    sessionId: null,
    kind: 'action_required',
    code: 'permission.required',
    meta: { toolName: 'mcp__cloudcli-execution__task_dispatch', toolInput: {} },
  });
  assert.equal(mcp.body, '请求授权：task_dispatch');

  const fallback = buildNotificationPayload({
    provider: 'zcode',
    sessionId: null,
    kind: 'action_required',
    code: 'permission.required',
    meta: {},
  });
  assert.equal(fallback.body, '有工具等待你的授权');

  const longCmd = buildNotificationPayload({
    provider: 'zcode',
    sessionId: null,
    kind: 'action_required',
    code: 'permission.required',
    meta: { toolName: 'Bash', toolInput: { command: 'echo '.concat('a'.repeat(300)) } },
  });
  assert.ok(longCmd.body.startsWith('请求执行：echo '));
  assert.ok(longCmd.body.endsWith('…'));
  assert.ok(longCmd.body.length < 180);
});

test('aborted run.stopped suppresses desktop notifications while completed run.stopped still delivers', async () => {
  await withIsolatedDatabase(() => {
    const user = userDb.createUser('notify-abort-user', 'hash');
    const userId = Number(user.id);
    notificationPreferencesDb.updatePreferences(userId, {
      channels: { webPush: false, desktop: true },
      events: { actionRequired: true, stop: true, error: true },
    });

    const delivered: string[] = [];
    const fakeSocket = {
      OPEN: 1,
      readyState: 1,
      send: (message: string) => {
        delivered.push(message);
      },
      close: () => undefined,
    } as unknown as WebSocket;

    registerDesktopNotificationClient({
      userId,
      deviceId: 'desktop-test-1',
      ws: fakeSocket,
    });

    try {
      notifyRunStopped({
        userId,
        provider: 'zcode',
        sessionId: 'sess-aborted-1',
        stopReason: 'aborted',
      });
      assert.equal(delivered.length, 0);

      notifyRunStopped({
        userId,
        provider: 'zcode',
        sessionId: 'sess-completed-1',
        stopReason: 'completed',
      });
      assert.equal(delivered.length, 1);
      const parsed = JSON.parse(delivered[0]) as { payload?: { data?: { code?: string; sessionId?: string } } };
      assert.equal(parsed.payload?.data?.code, 'run.stopped');
      assert.equal(parsed.payload?.data?.sessionId, 'sess-completed-1');
    } finally {
      unregisterDesktopNotificationClient(fakeSocket);
    }
  });
});
