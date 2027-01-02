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

test('per-connection model endpoints validate custom provider, preserve configVersion, and allow owner Weixin model updates', async () => {
  await withRouteHarness(
    async () => ({
      ok: true,
      platform: 'slack',
      workspaceId: 'T_MODEL_1',
      teamName: 'Model Team',
      botUserId: 'U_BOT',
    }),
    async ({ baseUrl, botId, db, credentialsFilePath }) => {
      // 1) Reject custom mode without a provider
      const invalidCreate = await fetch(`${baseUrl}/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          platform: 'slack',
          workspaceId: 'T_MODEL_1',
          botToken: 'xoxb-111111-1234',
          appToken: 'xapp-111111-5678',
          modelMode: 'custom',
        }),
      });
      assert.equal(invalidCreate.status, 400);
      const invalidBody = (await invalidCreate.json()) as { code: string };
      assert.equal(invalidBody.code, 'INVALID_IM_MODEL_CONFIG');

      // 2) Create Slack connection with custom provider/model/effort
      const createRes = await fetch(`${baseUrl}/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          platform: 'slack',
          workspaceId: 'T_MODEL_1',
          botToken: 'xoxb-111111-1234',
          appToken: 'xapp-111111-5678',
          modelMode: 'custom',
          customProvider: 'claude',
          customModel: 'claude-sonnet-4-6',
          customEffort: 'high',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = ((await createRes.json()) as {
        connection: {
          connectionId: string;
          modelMode: string;
          customProvider: string | null;
          customModel: string | null;
          customEffort: string | null;
          configVersion: number;
        };
      }).connection;
      assert.equal(created.modelMode, 'custom');
      assert.equal(created.customProvider, 'claude');
      assert.equal(created.customModel, 'claude-sonnet-4-6');
      assert.equal(created.customEffort, 'high');
      assert.equal(created.configVersion, 1);

      const before = await fsp.readFile(credentialsFilePath);
      const invalidPatch = await fetch(
        `${baseUrl}/api/im-channels/connections/${encodeURIComponent(created.connectionId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ customProvider: null, botToken: 'test-bot', appToken: 'test-app' }),
        },
      );
      assert.equal(invalidPatch.status, 400);
      assert.ok(before.equals(await fsp.readFile(credentialsFilePath)), 'Rejected update changed credentials');

      // 3) Toggle back to bot_default without bumping configVersion or losing stored custom_* fields
      const revertRes = await fetch(
        `${baseUrl}/api/im-channels/connections/${encodeURIComponent(created.connectionId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ modelMode: 'bot_default' }),
        },
      );
      assert.equal(revertRes.status, 200);
      const reverted = ((await revertRes.json()) as {
        connection: {
          modelMode: string;
          customProvider: string | null;
          customModel: string | null;
          customEffort: string | null;
          configVersion: number;
        };
      }).connection;
      assert.equal(reverted.modelMode, 'bot_default');
      assert.equal(reverted.customProvider, 'claude');
      assert.equal(reverted.customModel, 'claude-sonnet-4-6');
      assert.equal(reverted.customEffort, 'high');
      assert.equal(reverted.configVersion, 1);

      // 4) Weixin owner connection allows PATCHing model configuration while still blocking Slack token mutations
      const firstUser = userDb.getFirstUser();
      assert.ok(firstUser);
      const wxRow = db.createVerifiedOwnerConnection({
        platform: 'weixin',
        botId,
        displayName: 'WeChat',
        workspaceId: 'wx_acc_1',
        externalUserId: 'wx_owner_1',
        principalUserId: Number(firstUser.id),
        credentialRef: 'wx_cred_ref',
        credentialMask: 'wx:***',
      });

      const wxPatchRes = await fetch(
        `${baseUrl}/api/im-channels/connections/${encodeURIComponent(wxRow.connection_id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            modelMode: 'custom',
            customProvider: 'zcode',
            customModel: 'glm-5',
            customEffort: 'medium',
          }),
        },
      );
      assert.equal(wxPatchRes.status, 200);
      const wxPatched = ((await wxPatchRes.json()) as {
        connection: {
          modelMode: string;
          customProvider: string | null;
          customModel: string | null;
          customEffort: string | null;
          configVersion: number;
        };
      }).connection;
      assert.equal(wxPatched.modelMode, 'custom');
      assert.equal(wxPatched.customProvider, 'zcode');
      assert.equal(wxPatched.customModel, 'glm-5');
      assert.equal(wxPatched.customEffort, 'medium');
      assert.equal(wxPatched.configVersion, 1);
    },
  );
});

test('Slack enforces installation_owner_only, rejects missing/invalid principal, enforces archived-Bot lifecycle, and validates externalUserId', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-routes-sec-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  const credentialsFilePath = path.join(tempDir, 'im-credentials.json');
  await fsp.mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const owner = userDb.createUser('install-owner', 'hash');
  const other = userDb.createUser('other-user', 'hash');
  const ownerId = Number(owner.id);
  const otherId = Number(other.id);
  const projectRes = projectsDb.createProjectPath(workspaceDir, 'IM Security Project');
  assert.ok(projectRes.project);
  const bot = botsService.createBot({
    projectPath: projectRes.project.project_path,
    name: '安全测试 Bot',
    defaultProvider: 'codex',
    permissionMode: 'default',
    soulPrompt: 'Helper',
  });
  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => false,
    titleGenerator: null,
  });
  const imModule = createImChannelsModule({
    imDatabasePath: ':memory:',
    credentialsFilePath,
    skipRuntimeLock: true,
    installMode: 'git',
    botsRuntime,
    testAuth: async () => ({ ok: true, platform: 'slack', workspaceId: 'T_SEC', teamName: 'Sec Team', botUserId: 'U_BOT' }),
    runtime: {
      hasRuntime: () => true,
      run: async () => ({ terminalStatus: 'completed' }),
      abort: async () => true,
      stopBackgroundTask: async () => false,
      steer: async () => false,
      askSideQuestion: async () => ({ status: 'done' as const, answer: '' }),
    } as unknown as Parameters<typeof createImChannelsModule>[0]['runtime'],
  });
  assert.equal(imModule.db.initialize().ok, true);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const hdr = req.headers['x-test-user'];
    if (hdr !== undefined) {
      const parsed = Number(hdr);
      (req as express.Request & { user?: { id: unknown } }).user = {
        id: Number.isNaN(parsed) ? String(hdr) : parsed,
      };
    }
    next();
  });
  app.use('/api/im-channels', imModule.router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
    const code = (err as { code?: string })?.code ?? 'INTERNAL_ERROR';
    res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err), code });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const reqJson = (p: string, method: string, userHeader?: string, body?: unknown) =>
    fetch(`${baseUrl}/api/im-channels${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(userHeader !== undefined ? { 'x-test-user': userHeader } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  try {
    const draftPayload = { platform: 'slack', botToken: 'xoxb-sec', appToken: 'xapp-sec' };
    // Missing/invalid user -> 401
    assert.equal((await reqJson(`/bots/${bot.botId}/connections`, 'POST', undefined, draftPayload)).status, 401);
    assert.equal((await reqJson(`/bots/${bot.botId}/connections`, 'POST', 'abc', draftPayload)).status, 401);
    assert.equal((await reqJson('/test-draft', 'POST', undefined, draftPayload)).status, 401);
    // Non-owner -> 403 on create/test-draft
    assert.equal((await reqJson(`/bots/${bot.botId}/connections`, 'POST', String(otherId), draftPayload)).status, 403);
    assert.equal((await reqJson('/test-draft', 'POST', String(otherId), draftPayload)).status, 403);

    // Owner creates connection (inherits Bot permissions)
    const createdRes = await reqJson(`/bots/${bot.botId}/connections`, 'POST', String(ownerId), draftPayload);
    assert.equal(createdRes.status, 201);
    const created = ((await createdRes.json()) as { connection: { connectionId: string; remotePermissionMode: string } }).connection;
    assert.equal(created.remotePermissionMode, 'bot_default');
    for (const mode of ['plan', 'bypassPermissions', 'bot_default']) {
      const saved = await reqJson(`/connections/${created.connectionId}`, 'PATCH', String(ownerId), { remotePermissionMode: mode });
      assert.equal(saved.status, 200);
      assert.equal((await saved.json() as { connection: { remotePermissionMode: string } }).connection.remotePermissionMode, mode);
    }
    assert.equal((await reqJson(`/connections/${created.connectionId}`, 'PATCH', String(ownerId), { remotePermissionMode: 'unknown' })).status, 400);

    // Non-owner sees empty list & 404 on connection-scoped routes
    const otherList = ((await (await reqJson(`/bots/${bot.botId}/connections`, 'GET', String(otherId))).json()) as { connections: unknown[] });
    assert.deepEqual(otherList.connections, []);
    assert.equal((await reqJson(`/connections/${created.connectionId}`, 'PATCH', String(otherId), { enabled: false })).status, 404);
    assert.equal((await reqJson(`/connections/${created.connectionId}`, 'DELETE', String(otherId))).status, 404);
    assert.equal((await reqJson(`/connections/${created.connectionId}/bindings`, 'POST', String(otherId), { externalUserId: 'U1' })).status, 404);
    assert.equal((await reqJson(`/connections/${created.connectionId}/bindings/missing`, 'DELETE', String(otherId))).status, 404);

    // Invalid externalUserId (whitespace / newline) -> 400
    assert.equal((await reqJson(`/connections/${created.connectionId}/bindings`, 'POST', String(ownerId), { externalUserId: 'U1 bad' })).status, 400);
    assert.equal((await reqJson(`/connections/${created.connectionId}/bindings`, 'POST', String(ownerId), { externalUserId: 'U1\nU2' })).status, 400);

    // Valid binding succeeds
    const bindRes = await reqJson(`/connections/${created.connectionId}/bindings`, 'POST', String(ownerId), { externalUserId: 'U_OK_1' });
    assert.equal(bindRes.status, 201);
    const binding = ((await bindRes.json()) as { binding: { bindingId: string } }).binding;

    // Disable & archive Bot -> forbid re-enable and new bindings, allow unbind and delete
    assert.equal((await reqJson(`/connections/${created.connectionId}`, 'PATCH', String(ownerId), { enabled: false })).status, 200);
    botsService.archiveBot(bot.botId);
    assert.equal((await reqJson(`/connections/${created.connectionId}`, 'PATCH', String(ownerId), { enabled: true })).status, 404);
    const newBindArchived = await reqJson(`/connections/${created.connectionId}/bindings`, 'POST', String(ownerId), { externalUserId: 'U_NEW' });
    assert.equal(newBindArchived.status, 404);
    assert.equal((await newBindArchived.json() as { code: string }).code, 'BOT_INACTIVE');
    assert.equal((await reqJson(`/connections/${created.connectionId}/bindings/${binding.bindingId}`, 'DELETE', String(ownerId))).status, 200);
    assert.equal((await reqJson(`/connections/${created.connectionId}`, 'DELETE', String(ownerId))).status, 200);

    // Deactivated installation owner cannot manage Slack either
    const { getConnection } = await import('@/modules/database/index.js');
    getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(ownerId);
    assert.equal((await reqJson('/test-draft', 'POST', String(ownerId), draftPayload)).status, 403);
    assert.equal((await reqJson(`/bots/${bot.botId}/connections`, 'POST', String(ownerId), draftPayload)).status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await imModule.shutdown();
    botsRuntime.shutdown();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});
