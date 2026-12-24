/**
 * Route tests for `/api/im-channels` connection creation defaults:
 * - Blank `displayName` and `workspaceId` auto-detects `workspaceId` via `auth.test`
 *   and defaults `displayName` to `<teamName> Slack`.
 * - Explicit `workspaceId` with blank `displayName` skips `auth.test` and defaults
 *   `displayName` to `<botName> Slack`.
 * - Blank `workspaceId` with failing `auth.test` returns 400 (`IM_WORKSPACE_DETECTION_FAILED`)
 *   without creating a connection or persisting credentials.
 */

import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';
import type { ImConnectionTestResult } from '@/shared/types.js';

import { createImChannelsModule } from '../index.js';

async function withRouteHarness(
  testAuth: () => Promise<ImConnectionTestResult>,
  fn: (ctx: {
    baseUrl: string;
    botId: string;
    botName: string;
    credentialsFilePath: string;
    db: ReturnType<typeof createImChannelsModule>['db'];
  }) => Promise<void>,
): Promise<void> {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-routes-test-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  const credentialsFilePath = path.join(tempDir, 'im-credentials.json');
  await fsp.mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const user = userDb.createUser('im-route-tester', 'hashed');
  const userId = Number(user.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'IM Route Project');
  assert.ok(projectRes.project);
  const bot = botsService.createBot({
    projectPath: projectRes.project.project_path,
    name: '阿菲',
    defaultProvider: 'codex',
    permissionMode: 'default',
    soulPrompt: 'Helper bot',
  });

  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => false,
    titleGenerator: null,
  });

  const fakeRuntime = {
    hasRuntime: () => true,
    run: async () => ({ terminalStatus: 'completed' }),
    abort: async () => true,
    stopBackgroundTask: async () => false,
    steer: async () => false,
    askSideQuestion: async () => ({ status: 'done' as const, answer: '' }),
  };

  const imModule = createImChannelsModule({
    imDatabasePath: ':memory:',
    credentialsFilePath,
    skipRuntimeLock: true,
    installMode: 'git',
    botsRuntime,
    testAuth: async () => testAuth(),
    runtime: fakeRuntime as unknown as Parameters<typeof createImChannelsModule>[0]['runtime'],
    commandRouterDeps: {
      listProviderSkills: async () => [],
      listCustomCommands: async () => [],
      getProviderCapabilities: () => ({
        supportsCompaction: false,
        supportsContextClearing: false,
        supportsSideQuestions: false,
      }),
    },
  });
  assert.equal(imModule.db.initialize().ok, true);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user?: { id: number } }).user = { id: userId };
    next();
  });
  app.use('/api/im-channels', imModule.router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
    const code = (err as { code?: string })?.code ?? 'INTERNAL_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    res.status(statusCode).json({ error: message, code });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    await fn({
      baseUrl: `http://127.0.0.1:${port}`,
      botId: bot.botId,
      botName: bot.name,
      credentialsFilePath,
      db: imModule.db,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await imModule.shutdown();
    closeConnection();
    if (prevDb === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDb;
    }
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
}

test('POST /bots/:botId/connections auto-detects workspaceId and displayName when omitted', async () => {
  let probeCount = 0;
  await withRouteHarness(
    async () => {
      probeCount += 1;
      return {
        ok: true,
        platform: 'slack',
        workspaceId: 'T_AUTO_999',
        teamName: 'Acme Workspace',
        botUserId: 'U_BOT',
      };
    },
    async ({ baseUrl, botId, db }) => {
      const res = await fetch(`${baseUrl}/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          platform: 'slack',
          botToken: 'xoxb-111111-1234',
          appToken: 'xapp-111111-5678',
        }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as {
        connection: { workspaceId: string; displayName: string };
      };
      assert.equal(probeCount, 1);
      assert.equal(body.connection.workspaceId, 'T_AUTO_999');
      assert.equal(body.connection.displayName, 'Acme Workspace Slack');
      assert.equal(db.listConnectionsByBotId(botId).length, 1);
    },
  );
});

test('POST /bots/:botId/connections skips auth.test when workspaceId is provided and defaults displayName to bot name', async () => {
  let probeCount = 0;
  await withRouteHarness(
    async () => {
      probeCount += 1;
      return { ok: true, platform: 'slack', workspaceId: 'T_UNUSED' };
    },
    async ({ baseUrl, botId, botName }) => {
      const res = await fetch(`${baseUrl}/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          platform: 'slack',
          workspaceId: 'T_MANUAL_123',
          displayName: '   ',
          botToken: 'xoxb-111111-1234',
          appToken: 'xapp-111111-5678',
        }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as {
        connection: { workspaceId: string; displayName: string };
      };
      assert.equal(probeCount, 0);
      assert.equal(body.connection.workspaceId, 'T_MANUAL_123');
      assert.equal(body.connection.displayName, `${botName} Slack`);
    },
  );
});

test('POST /bots/:botId/connections returns 400 and does not save credentials when auto-detect fails', async () => {
  await withRouteHarness(
    async () => ({
      ok: false,
      platform: 'slack',
      error: 'invalid_auth',
    }),
    async ({ baseUrl, botId, credentialsFilePath, db }) => {
      const res = await fetch(`${baseUrl}/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          platform: 'slack',
          botToken: 'xoxb-bad-token',
          appToken: 'xapp-bad-token',
        }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code: string; error: string };
      assert.equal(body.code, 'IM_WORKSPACE_DETECTION_FAILED');
      assert.match(body.error, /invalid_auth/);
      assert.equal(db.listConnectionsByBotId(botId).length, 0);
      await assert.rejects(() => fsp.access(credentialsFilePath));
    },
  );
});
