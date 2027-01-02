import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  scheduledJobsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { setImSessionPlatformLookup } from '@/modules/providers/index.js';
import {
  broadcastSessionRemoved,
  broadcastSessionUpserted,
  broadcastSessionUpsertedBatch,
} from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'session-upsert-broadcast-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    setImSessionPlatformLookup(null);
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an upsert always carries the provider session id', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-1', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-1', 'native-1');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-1');

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].kind, 'session_upserted');
    assert.equal(connection.frames[0].sessionId, 'app-1');
    assert.equal(connection.frames[0].providerSessionId, 'native-1');
  });
});

test('the watcher path resolves a provider-native id to the same canonical event', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-2', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-2', 'native-2');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    // The sessions watcher only ever knows the id written in the transcript.
    await broadcastSessionUpsertedBatch(['native-2']);

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].sessionId, 'app-2');
    assert.equal(connection.frames[0].providerSessionId, 'native-2');
  });
});

test('a session with no provider id yet reports null rather than omitting the field', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-3', 'claude', '/workspace/demo');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-3');

    assert.equal(connection.frames.length, 1);
    assert.ok('providerSessionId' in connection.frames[0]);
    assert.equal(connection.frames[0].providerSessionId, null);
  });
});

test('an unresolvable id broadcasts nothing', async () => {
  await withIsolatedDatabase(async () => {
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('does-not-exist');
    await broadcastSessionUpsertedBatch(['also-missing']);

    assert.deepEqual(connection.frames, []);
  });
});

test('a batch delivers every resolvable session and skips the rest', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-4', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-5', 'claude', '/workspace/demo');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpsertedBatch(['app-4', 'missing', 'app-5']);

    assert.deepEqual(
      connection.frames.map((frame) => frame.sessionId),
      ['app-4', 'app-5'],
    );
  });
});

test('a closed socket is skipped', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-6', 'claude', '/workspace/demo');

    const open = new FakeConnection();
    const closing = new FakeConnection();
    closing.readyState = 3;
    connectedClients.add(open as never);
    connectedClients.add(closing as never);

    await broadcastSessionUpserted('app-6');

    assert.equal(open.frames.length, 1);
    assert.deepEqual(closing.frames, []);
  });
});

test('a removal carries every id in one frame', () => {
  const connection = new FakeConnection();
  connectedClients.clear();
  connectedClients.add(connection as never);

  broadcastSessionRemoved(['app-7', 'app-8']);

  assert.equal(connection.frames.length, 1);
  assert.equal(connection.frames[0].kind, 'session_removed');
  assert.deepEqual(connection.frames[0].sessionIds, ['app-7', 'app-8']);
  assert.equal(typeof connection.frames[0].timestamp, 'string');
});

test('an empty removal list broadcasts nothing', () => {
  const connection = new FakeConnection();
  connectedClients.clear();
  connectedClients.add(connection as never);

  broadcastSessionRemoved([]);

  assert.deepEqual(connection.frames, []);
});

test('an upsert includes IM channel and scheduled job origin fields when bound', async () => {
  await withIsolatedDatabase(async () => {
    const user = userDb.createUser('origin-tester', 'hash');
    sessionsDb.createAppSession('app-origin-1', 'claude', '/workspace/demo', 'Scheduled IM session');
    const job = scheduledJobsDb.create({
      userId: Number(user.id),
      name: 'Hourly check',
      provider: 'claude',
      projectPath: '/workspace/demo',
      sessionId: 'app-origin-1',
      sessionMode: 'reuse',
      rotateAfterDays: null,
      prompt: 'Check status',
      options: {},
      cronExpression: '0 * * * *',
      timezone: 'UTC',
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
      botId: null,
    });
    setImSessionPlatformLookup((sessionIds) => {
      const map = new Map<string, 'weixin' | 'slack'>();
      if (sessionIds.includes('app-origin-1')) {
        map.set('app-origin-1', 'weixin');
      }
      return map;
    });

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-origin-1');

    assert.equal(connection.frames.length, 1);
    const session = connection.frames[0].session as Record<string, unknown>;
    assert.equal(session.imChannelType, 'weixin');
    assert.equal(session.scheduledJobId, job.id);
  });
});

test('an upsert reports null origin fields for plain sessions', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-plain-1', 'claude', '/workspace/demo', 'Plain session');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-plain-1');

    assert.equal(connection.frames.length, 1);
    const session = connection.frames[0].session as Record<string, unknown>;
    assert.equal(session.imChannelType, null);
    assert.equal(session.scheduledJobId, null);
  });
});

test('a session belonging to an archived project is not broadcast', async () => {
  await withIsolatedDatabase(async () => {
    projectsDb.ensureProjectPath('/workspace/archived-demo');
    projectsDb.updateProjectIsArchived('/workspace/archived-demo', true);
    sessionsDb.createAppSession('app-archived-proj-1', 'claude', '/workspace/archived-demo', 'Hidden session');
    sessionsDb.assignProviderSessionId('app-archived-proj-1', 'native-archived-proj-1');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-archived-proj-1');
    await broadcastSessionUpsertedBatch(['native-archived-proj-1']);
    assert.deepEqual(connection.frames, []);

    projectsDb.updateProjectIsArchived('/workspace/archived-demo', false);
    await broadcastSessionUpserted('app-archived-proj-1');
    const [restoredFrame] = connection.frames as Array<Record<string, unknown>>;
    assert.equal(connection.frames.length, 1);
    assert.equal(restoredFrame?.sessionId, 'app-archived-proj-1');
  });
});
