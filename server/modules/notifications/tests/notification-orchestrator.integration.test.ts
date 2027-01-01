import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import webPush from 'web-push';
import type { WebSocket } from 'ws';

import {
  closeConnection,
  initializeDatabase,
  notificationPreferencesDb,
  pushSubscriptionsDb,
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
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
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

const APPLE_DEVICE_TOKEN = 'QAbCdEfGhIjKlMnOpQrStUvWxYz0123456789fakeDeviceToken';
const APPLE_ENDPOINT = `https://web.push.apple.com/${APPLE_DEVICE_TOKEN}`;

type PushDeliveryOutcome = { warnings: string[]; storedEndpoints: string[] };
type FakePushSend = (endpoint: string, options: unknown) => Promise<unknown>;

async function deliverWebPush(endpoints: string[], send: FakePushSend): Promise<PushDeliveryOutcome> {
  let outcome: PushDeliveryOutcome = { warnings: [], storedEndpoints: [] };

  await withIsolatedDatabase(async () => {
    const userId = Number(userDb.createUser('push-user', 'hash').id);
    for (const endpoint of endpoints) {
      pushSubscriptionsDb.saveSubscription(userId, endpoint, 'p256dh-key', 'auth-key');
    }
    const preferences = notificationPreferencesDb.getPreferences(userId);
    notificationPreferencesDb.updatePreferences(userId, {
      ...preferences,
      channels: { ...preferences.channels, webPush: true, desktop: false },
    });

    const sendNotification = mock.method(
      webPush,
      'sendNotification',
      (subscription: { endpoint: string }, _payload: string, options: unknown) => send(subscription.endpoint, options),
    );
    const warnings: string[] = [];
    const warn = mock.method(console, 'warn', (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    try {
      notifyUserIfEnabled({
        userId,
        event: {
          ...createNotificationEvent({ provider: 'system', code: 'push.enabled' }),
          dedupeKey: `web-push-failure:${Math.random()}`,
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(sendNotification.mock.callCount(), endpoints.length);
      outcome = {
        warnings,
        storedEndpoints: pushSubscriptionsDb.getSubscriptions(userId).map((row) => row.endpoint),
      };
    } finally {
      sendNotification.mock.restore();
      warn.mock.restore();
    }
  });

  return outcome;
}

function pushServiceResponse(statusCode: number, body: string) {
  return Object.assign(new Error('Received unexpected response code'), {
    statusCode,
    body,
    endpoint: APPLE_ENDPOINT,
  });
}

test('web push failure logs status and sanitized body without device tokens and keeps valid subscriptions', async () => {
  const { warnings, storedEndpoints } = await deliverWebPush([APPLE_ENDPOINT], () =>
    Promise.reject(pushServiceResponse(403, `{"reason":"BadJwtToken","echo":"${APPLE_ENDPOINT}"}\u009b\u202e\n`)),
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[WebPush\].*web\.push\.apple\.com.*403.*BadJwtToken/);
  assert.ok(!warnings[0].includes(APPLE_DEVICE_TOKEN));
  assert.doesNotMatch(warnings[0], /\p{Cc}|\p{Cf}/u);
  assert.deepEqual(storedEndpoints, [APPLE_ENDPOINT]);
});

test('web push removes expired (404/410) subscriptions quietly and passes timeout option', async () => {
  const unresponsiveEndpoint = 'https://push.example.net/never-answers';
  const { warnings, storedEndpoints } = await deliverWebPush([APPLE_ENDPOINT, unresponsiveEndpoint], (endpoint, options) => {
    if (endpoint === APPLE_ENDPOINT) return Promise.reject(pushServiceResponse(410, ''));
    const timeout = (options as { timeout?: unknown } | undefined)?.timeout;
    return typeof timeout === 'number' && timeout > 0
      ? Promise.reject(new Error('Socket timeout'))
      : new Promise(() => {});
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /push\.example\.net.*Socket timeout/);
  assert.deepEqual(storedEndpoints, [unresponsiveEndpoint]);
});

test('web push caps long failure bodies at 200 code points without splitting surrogate pairs', async () => {
  const { warnings } = await deliverWebPush([APPLE_ENDPOINT], () =>
    Promise.reject(pushServiceResponse(500, '\u{1F600}'.repeat(300))),
  );
  assert.equal(warnings.length, 1);
  const detail = warnings[0].slice(warnings[0].indexOf('HTTP 500'));
  assert.equal(detail, `HTTP 500 ${'\u{1F600}'.repeat(191)}`);
  assert.doesNotMatch(detail, /\p{Cs}/u);
});
