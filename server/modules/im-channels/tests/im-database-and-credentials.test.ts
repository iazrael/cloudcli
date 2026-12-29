/**
 * Unit tests for `im-database.service.ts`, `im-credentials.service.ts`,
 * `im-state-adapter.service.ts`, and `isImAutoConnectEnabled`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { resolveImConnectionModelTarget } from '@/shared/utils.js';

import { isImAutoConnectEnabled } from '../im-connection-manager.service.js';
import { createImCredentialsService } from '../im-credentials.service.js';
import { createImDatabaseService, mapImConnectionRow } from '../im-database.service.js';
import { SqliteImStateAdapter } from '../im-state-adapter.service.js';

test('in-memory database mode isolates im.db and im-credentials in memory without writing to workspace root', async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  closeConnection();

  try {
    await initializeDatabase();
    const db = createImDatabaseService();
    const initRes = db.initialize();
    assert.equal(initRes.ok, true);
    assert.equal(db.getDatabasePath(), ':memory:');

    const creds = createImCredentialsService();
    assert.equal(creds.getResolvedFilePath(), null);
    const saved = creds.saveSlackCredentials({
      botToken: 'xoxb-1111111111-secret',
      appToken: 'xapp-1-2222222222-secret',
    });
    assert.doesNotMatch(saved.credentialMask, /secret/);
    assert.equal(fs.existsSync(path.resolve('im-credentials.json')), false);

    const resolved = creds.resolveSlackCredentials(saved.credentialRef);
    assert.equal(resolved.botToken, 'xoxb-1111111111-secret');
    assert.equal(resolved.appToken, 'xapp-1-2222222222-secret');

    const stateAdapter = new SqliteImStateAdapter(db, 'conn-1');
    await stateAdapter.subscribe('slack:D1:');
    assert.equal(await stateAdapter.isSubscribed('slack:D1:'), true);
    const lock = await stateAdapter.acquireLock('slack:D1:', 5000);
    assert.ok(lock);
    assert.equal(await stateAdapter.acquireLock('slack:D1:', 5000), null);
    assert.equal(await stateAdapter.extendLock(lock, 5000), true);
    const warn = t.mock.method(console, 'warn', (..._args: unknown[]) => undefined);
    const write = t.mock.method(db, 'sdkStateSet', () => { throw new Error('storage unavailable'); });
    assert.equal(await stateAdapter.extendLock(lock, 5000), false);
    assert.equal(warn.mock.callCount(), 1);
    assert.ok(!JSON.stringify(warn.mock.calls[0]?.arguments).includes(lock.token));
    write.mock.restore();
    await stateAdapter.releaseLock(lock);
    assert.ok(await stateAdapter.acquireLock('slack:D1:', 5000));

    db.close();
  } finally {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
  }
});

test('file-mode credentials enforce 0600 atomic writes and strict env: prefix allowlist', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-creds-test-'));
  const credFile = path.join(tempDir, 'im-credentials.json');
  const prevSlackBot = process.env.SLACK_TEST_BOT_TOKEN;
  const prevSlackApp = process.env.SLACK_TEST_APP_TOKEN;
  process.env.SLACK_TEST_BOT_TOKEN = 'xoxb-env-token';
  process.env.SLACK_TEST_APP_TOKEN = 'xapp-env-token';

  try {
    const creds = createImCredentialsService({ filePath: credFile });

    // Reject disallowed env references like JWT_SECRET
    assert.throws(
      () => creds.saveSlackCredentials({
        botToken: 'env:JWT_SECRET',
        appToken: 'env:SLACK_TEST_APP_TOKEN',
      }),
      /Only CLOUDCLI_IM_\* and SLACK_\* prefixes are permitted/,
    );

    const saved = creds.saveSlackCredentials({
      botToken: 'env:SLACK_TEST_BOT_TOKEN',
      appToken: 'env:SLACK_TEST_APP_TOKEN',
    });
    assert.equal(saved.credentialMask, 'bot:env:SLACK_TEST_BOT_TOKEN | app:env:SLACK_TEST_APP_TOKEN');
    assert.equal(fs.existsSync(credFile), true);
    const mode = fs.statSync(credFile).mode & 0o777;
    assert.equal(mode, 0o600);

    const resolved = creds.resolveSlackCredentials(saved.credentialRef);
    assert.equal(resolved.botToken, 'xoxb-env-token');
    assert.equal(resolved.appToken, 'xapp-env-token');
  } finally {
    if (prevSlackBot === undefined) delete process.env.SLACK_TEST_BOT_TOKEN;
    else process.env.SLACK_TEST_BOT_TOKEN = prevSlackBot;
    if (prevSlackApp === undefined) delete process.env.SLACK_TEST_APP_TOKEN;
    else process.env.SLACK_TEST_APP_TOKEN = prevSlackApp;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('corrupt im.db fails closed without deleting file and runtime lock blocks concurrent owner', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-db-failclosed-'));
  const corruptPath = path.join(tempDir, 'corrupt-im.db');
  const validPath = path.join(tempDir, 'locked-im.db');

  try {
    // 1) Corrupt file: fail-closed and preserve bytes on disk
    fs.writeFileSync(corruptPath, 'NOT A VALID SQLITE DATABASE FILE');
    const corruptDb = createImDatabaseService({ imDatabasePath: corruptPath });
    const res = corruptDb.initialize();
    assert.equal(res.ok, false);
    assert.equal(corruptDb.isHealthy(), false);
    assert.equal(fs.readFileSync(corruptPath, 'utf8'), 'NOT A VALID SQLITE DATABASE FILE');

    // 2) Runtime lock prevents second service from opening same im.db concurrently
    const first = createImDatabaseService({ imDatabasePath: validPath });
    assert.equal(first.initialize().ok, true);
    const second = createImDatabaseService({ imDatabasePath: validPath });
    const secondRes = second.initialize();
    assert.equal(secondRes.ok, false);
    assert.equal(second.isHealthy(), false);
    first.close();
    second.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('isImAutoConnectEnabled disables auto-connect in git dev mode unless explicitly opted in', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevEnable = process.env.CLOUDCLI_ENABLE_IM;
  const prevDisable = process.env.CLOUDCLI_DISABLE_IM;

  try {
    process.env.NODE_ENV = 'development';
    delete process.env.CLOUDCLI_ENABLE_IM;
    delete process.env.CLOUDCLI_DISABLE_IM;

    assert.equal(isImAutoConnectEnabled('git'), false);
    assert.equal(isImAutoConnectEnabled('npm'), true);

    process.env.CLOUDCLI_ENABLE_IM = '1';
    assert.equal(isImAutoConnectEnabled('git'), true);

    process.env.CLOUDCLI_DISABLE_IM = '1';
    assert.equal(isImAutoConnectEnabled('npm'), false);
    assert.equal(isImAutoConnectEnabled('git'), false);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevEnable === undefined) delete process.env.CLOUDCLI_ENABLE_IM;
    else process.env.CLOUDCLI_ENABLE_IM = prevEnable;
    if (prevDisable === undefined) delete process.env.CLOUDCLI_DISABLE_IM;
    else process.env.CLOUDCLI_DISABLE_IM = prevDisable;
  }
});

test('after a crash only the new exclusive im.db owner can retire abandoned Weixin leases', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'im-crash-lease-'));
  const file=path.join(root,'im.db');
  let db=createImDatabaseService({imDatabasePath:file});
  try {
    assert.equal(db.initialize().ok,true);
    const {connection_id:id}=db.createVerifiedOwnerConnection({platform:'weixin',botId:'bot',displayName:'wx',workspaceId:'acc',externalUserId:'owner',
      principalUserId:1,credentialRef:'ref',credentialMask:'mask'});
    const wx=new SqliteImStateAdapter(db,id);
    assert.ok(await wx.acquireLock('adapter-poll',180_000));
    await wx.set('cursor','checkpoint');
    await wx.set('sent:stable-id','accepted');
    const slack=new SqliteImStateAdapter(db,'slack-fixture');
    assert.ok(await slack.acquireLock('unrelated',180_000));
    // Closing the physical DB without calling the adapter stop leaves the same state as a crash.
    db.close();
    db=createImDatabaseService({imDatabasePath:file,skipRuntimeLock:true});
    assert.ok(db.initialize().ok);
    assert.equal(await new SqliteImStateAdapter(db,id).acquireLock('adapter-poll',180_000),null);
    db.close();
    db=createImDatabaseService({imDatabasePath:file});
    assert.ok(db.initialize().ok);
    const recovered=new SqliteImStateAdapter(db,id);
    assert.ok(await recovered.acquireLock('adapter-poll',180_000));
    assert.equal(await recovered.get('cursor'),'checkpoint');
    assert.equal(await recovered.get('sent:stable-id'),'accepted');
    assert.equal(await new SqliteImStateAdapter(db,'slack-fixture').acquireLock('unrelated',180_000),null);
    // Repeated initialize of a live DB must never steal the active lease.
    assert.ok(db.initialize().ok);
    assert.equal(await recovered.acquireLock('adapter-poll',180_000),null);
  } finally {db.close();await rm(root,{recursive:true,force:true});}
});

test('getActiveSessionPlatforms resolves active conversation platforms and drops invalidated ones', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'im-session-platforms-'));
  const db = createImDatabaseService({ imDatabasePath: path.join(root, 'im.db') });
  try {
    assert.equal(db.initialize().ok, true);
    const weixin = db.createConnection({
      platform: 'weixin', botId: 'bot-1', displayName: 'WeChat', workspaceId: 'ws-wx',
      externalInstallationId: 'install-wx', credentialRef: 'ref', credentialMask: 'mask',
    });
    const slack = db.createConnection({
      platform: 'slack', botId: 'bot-1', displayName: 'Slack', workspaceId: 'ws-slack',
      externalInstallationId: 'install-slack', credentialRef: 'ref', credentialMask: 'mask',
    });
    db.createConversation({
      connectionId: weixin.connection_id, workspaceId: 'ws-wx', channelId: 'c-wx',
      conversationKind: 'dm', canonicalThreadKey: 'dm:key-wx', botId: 'bot-1', sessionId: 's-weixin',
    });
    db.createConversation({
      connectionId: slack.connection_id, workspaceId: 'ws-slack', channelId: 'c-slack',
      conversationKind: 'dm', canonicalThreadKey: 'dm:key-slack', botId: 'bot-1', sessionId: 's-slack',
    });

    const platforms = db.getActiveSessionPlatforms(['s-weixin', 's-slack', 's-plain']);
    assert.equal(platforms.get('s-weixin'), 'weixin');
    assert.equal(platforms.get('s-slack'), 'slack');
    assert.equal(platforms.has('s-plain'), false, 'sessions without an IM conversation stay absent');

    db.invalidateConversationsBySessionId('s-weixin');
    assert.equal(db.getActiveSessionPlatforms(['s-weixin']).has('s-weixin'), false);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('getActiveSessionPlatforms degrades to an empty map on an unavailable im.db instead of throwing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'im-session-platforms-degraded-'));
  const corruptPath = path.join(root, 'corrupt-im.db');
  fs.writeFileSync(corruptPath, 'NOT A VALID SQLITE DATABASE FILE');
  const db = createImDatabaseService({ imDatabasePath: corruptPath, skipRuntimeLock: true });
  try {
    assert.equal(db.initialize().ok, false);
    assert.equal(db.getActiveSessionPlatforms(['s1']).size, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('schema v4 migration adds per-connection model columns and preserves custom settings across mode toggles', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'im-v4-migration-'));
  const file = path.join(root, 'im.db');
  const Database = (await import('better-sqlite3')).default;

  // Seed a legacy v3 database lacking `model_mode` and `custom_*` columns.
  const raw = new Database(file);
  raw.exec(`
    CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO im_schema_migrations (version, applied_at) VALUES (3, '2026-12-20T00:00:00.000Z');
    CREATE TABLE im_connections (
      connection_id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      display_name TEXT NOT NULL,
      external_installation_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_error TEXT,
      credential_ref TEXT NOT NULL,
      credential_mask TEXT NOT NULL,
      group_mode TEXT NOT NULL DEFAULT 'disabled',
      allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]',
      remote_permission_mode TEXT NOT NULL DEFAULT 'default',
      approval_timeout_ms INTEGER NOT NULL DEFAULT 600000,
      max_queue_depth INTEGER NOT NULL DEFAULT 5,
      inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000,
      config_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO im_connections (
      connection_id, platform, display_name, external_installation_id, workspace_id,
      bot_id, enabled, status, credential_ref, credential_mask, created_at, updated_at
    ) VALUES (
      'legacy-conn', 'slack', 'Legacy Slack', 'T1:cred1', 'T1',
      'bot-1', 1, 'connected', 'cred1', 'mask', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
    );
  `);
  raw.close();

  const db = createImDatabaseService({ imDatabasePath: file });
  try {
    assert.equal(db.initialize().ok, true);
    const migrated = db.getConnectionById('legacy-conn');
    assert.ok(migrated);
    const summary = mapImConnectionRow(migrated);
    assert.equal(summary.modelMode, 'bot_default');
    assert.equal(summary.customProvider, null);
    assert.equal(summary.customModel, null);
    assert.equal(summary.customEffort, null);

    const botDefaults = {
      defaultProvider: 'codex' as const,
      defaultModel: 'gpt-5.4',
      defaultEffort: 'medium',
    };
    assert.deepEqual(resolveImConnectionModelTarget(botDefaults, migrated), {
      provider: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      isCustom: false,
    });

    const customized = db.updateConnection('legacy-conn', {
      modelMode: 'custom',
      customProvider: 'claude',
      customModel: 'claude-sonnet-4-6',
      customEffort: 'high',
    });
    assert.ok(customized);
    assert.equal(customized.config_version, 1);
    assert.deepEqual(resolveImConnectionModelTarget(botDefaults, customized), {
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      isCustom: true,
    });

    // Switching back to `bot_default` keeps stored `custom_*` values intact for quick restore.
    const reverted = db.updateConnection('legacy-conn', {
      modelMode: 'bot_default',
    });
    assert.ok(reverted);
    assert.equal(reverted.model_mode, 'bot_default');
    assert.equal(reverted.custom_provider, 'claude');
    assert.equal(reverted.custom_model, 'claude-sonnet-4-6');
    assert.equal(reverted.custom_effort, 'high');
    assert.equal(resolveImConnectionModelTarget(botDefaults, reverted).isCustom, false);
    assert.equal(resolveImConnectionModelTarget(botDefaults, reverted).provider, 'codex');
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('schema v8 migration promotes legacy default connections without bumping config_version, cleans received status, creates indexes, and rolls back atomically on failure', async () => {
  const { default: Database } = await import('better-sqlite3');
  const root = await mkdtemp(path.join(os.tmpdir(), 'im-v8-mig-'));
  const file = path.join(root, 'im.db');
  const seed = new Database(file);
  seed.exec(`
    CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO im_schema_migrations (version, applied_at) VALUES (7, '2026-12-20T00:00:00.000Z');
    CREATE TABLE im_connections (
      connection_id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      display_name TEXT NOT NULL,
      external_installation_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_error TEXT,
      credential_ref TEXT NOT NULL,
      credential_mask TEXT NOT NULL,
      group_mode TEXT NOT NULL DEFAULT 'disabled',
      allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]',
      remote_permission_mode TEXT NOT NULL DEFAULT 'default',
      model_mode TEXT NOT NULL DEFAULT 'bot_default',
      custom_provider TEXT,
      custom_model TEXT,
      custom_effort TEXT,
      approval_timeout_ms INTEGER NOT NULL DEFAULT 600000,
      max_queue_depth INTEGER NOT NULL DEFAULT 5,
      inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000,
      config_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (platform, external_installation_id)
    );
    INSERT INTO im_connections (
      connection_id, platform, display_name, external_installation_id, workspace_id,
      bot_id, enabled, status, credential_ref, credential_mask, remote_permission_mode,
      config_version, created_at, updated_at
    ) VALUES (
      'conn-v7', 'slack', 'Legacy v7', 'T7:c7', 'T7',
      'bot-7', 1, 'connected', 'c7', 'mask', 'default', 3,
      '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
    );
    CREATE TABLE im_inbox (
      inbox_id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      reply_thread_ts TEXT,
      source_message_ts TEXT,
      external_user_id TEXT NOT NULL,
      principal_user_id INTEGER NOT NULL,
      canonical_thread_key TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      session_id TEXT,
      run_id TEXT,
      prompt_text TEXT,
      allow_slash_passthrough INTEGER NOT NULL DEFAULT 0,
      coalesce_barrier INTEGER NOT NULL DEFAULT 0,
      attachment_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      config_version_at_accept INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER,
      engine_launched INTEGER NOT NULL DEFAULT 0,
      dispatch_after INTEGER NOT NULL DEFAULT 0,
      merged_into_inbox_id TEXT,
      merged_source_keys_json TEXT,
      error_code TEXT,
      error_message TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (connection_id, idempotency_key)
    );
    INSERT INTO im_inbox (
      inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
      external_user_id, principal_user_id, canonical_thread_key, bot_id,
      prompt_text, status, config_version_at_accept, expires_at, created_at, updated_at
    ) VALUES (
      'inb-received', 'conn-v7', 'ev-received', 'T7', 'D7',
      'U7', 1, 'dm:T7:D7:U7', 'bot-7', 'hi', 'received', 3, 9999999999999, 1000, 1000
    );
    CREATE TABLE im_outbox (
      outbox_id TEXT PRIMARY KEY,
      inbox_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      run_id TEXT,
      segment_key TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_ts TEXT,
      target_message_ts TEXT,
      external_user_id TEXT,
      principal_user_id INTEGER,
      content_markdown TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (inbox_id, segment_key)
    );
  `);
  seed.close();

  const db = createImDatabaseService({ imDatabasePath: file, skipRuntimeLock: true });
  try {
    assert.equal(db.initialize().ok, true);
    const conn = db.getConnectionById('conn-v7');
    assert.equal(conn?.remote_permission_mode, 'acceptEdits');
    assert.equal(conn?.config_version, 3);
    assert.equal(db.getInboxById('inb-received')?.status, 'queued');

    // Explicit PATCH back to default persists permanently across reopen.
    const downgraded = db.updateConnection('conn-v7', { remotePermissionMode: 'default' });
    assert.equal(downgraded?.remote_permission_mode, 'default');
    db.close();

    const rawCheck = new Database(file);
    try {
      const inboxIdx = rawCheck.pragma('index_list(im_inbox)') as Array<{ name: string }>;
      const outboxIdx = rawCheck.pragma('index_list(im_outbox)') as Array<{ name: string }>;
      assert.equal(inboxIdx.some((i) => i.name === 'idx_im_inbox_merged_into'), true);
      assert.equal(outboxIdx.some((i) => i.name === 'idx_im_outbox_conn_pending'), true);
      const version = rawCheck.prepare('SELECT MAX(version) as v FROM im_schema_migrations').get() as { v: number };
      assert.equal(version.v, 9);
      const savedPerm = rawCheck.prepare("SELECT remote_permission_mode FROM im_connections WHERE connection_id = 'conn-v7'").get() as { remote_permission_mode: string };
      assert.equal(savedPerm.remote_permission_mode, 'default');
    } finally {
      rawCheck.close();
    }

    // Atomic rollback test: inject a failing trigger on im_schema_migrations v8 insert
    const rollbackFile = path.join(root, 'im-rollback.db');
    const rbSeed = new Database(rollbackFile);
    rbSeed.exec(`
      CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO im_schema_migrations (version, applied_at) VALUES (7, '2026-12-20T00:00:00.000Z');
      CREATE TRIGGER fail_v8 BEFORE INSERT ON im_schema_migrations WHEN NEW.version = 8
      BEGIN SELECT RAISE(ABORT, 'simulated v8 failure'); END;
      CREATE TABLE im_connections (
        connection_id TEXT PRIMARY KEY, platform TEXT NOT NULL, display_name TEXT NOT NULL,
        external_installation_id TEXT NOT NULL, workspace_id TEXT NOT NULL, bot_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'disconnected', last_error TEXT,
        credential_ref TEXT NOT NULL, credential_mask TEXT NOT NULL, group_mode TEXT NOT NULL DEFAULT 'disabled',
        allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]', remote_permission_mode TEXT NOT NULL DEFAULT 'default',
        model_mode TEXT NOT NULL DEFAULT 'bot_default', custom_provider TEXT, custom_model TEXT, custom_effort TEXT,
        approval_timeout_ms INTEGER NOT NULL DEFAULT 600000, max_queue_depth INTEGER NOT NULL DEFAULT 5,
        inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000, config_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (platform, external_installation_id)
      );
      INSERT INTO im_connections (
        connection_id, platform, display_name, external_installation_id, workspace_id,
        bot_id, enabled, status, credential_ref, credential_mask, remote_permission_mode,
        config_version, created_at, updated_at
      ) VALUES (
        'conn-rb', 'slack', 'Rollback v7', 'TRB:c1', 'TRB',
        'bot-rb', 1, 'connected', 'c1', 'mask', 'default', 1,
        '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
      );
      CREATE TABLE im_inbox (
        inbox_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
        workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL, reply_thread_ts TEXT, source_message_ts TEXT,
        external_user_id TEXT NOT NULL, principal_user_id INTEGER NOT NULL, canonical_thread_key TEXT NOT NULL,
        bot_id TEXT NOT NULL, session_id TEXT, run_id TEXT, prompt_text TEXT,
        allow_slash_passthrough INTEGER NOT NULL DEFAULT 0, coalesce_barrier INTEGER NOT NULL DEFAULT 0,
        attachment_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, config_version_at_accept INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, engine_launched INTEGER NOT NULL DEFAULT 0,
        dispatch_after INTEGER NOT NULL DEFAULT 0, merged_into_inbox_id TEXT, merged_source_keys_json TEXT,
        error_code TEXT, error_message TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, UNIQUE (connection_id, idempotency_key)
      );
      INSERT INTO im_inbox (
        inbox_id, connection_id, idempotency_key, workspace_id, channel_id,
        external_user_id, principal_user_id, canonical_thread_key, bot_id,
        prompt_text, status, config_version_at_accept, expires_at, created_at, updated_at
      ) VALUES (
        'inb-rb', 'conn-rb', 'ev-rb', 'TRB', 'DRB',
        'URB', 1, 'dm:TRB:DRB:URB', 'bot-rb', 'hi', 'received', 1, 9999999999999, 1000, 1000
      );
      CREATE TABLE im_outbox (
        outbox_id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL, connection_id TEXT NOT NULL, run_id TEXT,
        segment_key TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT, target_message_ts TEXT,
        external_user_id TEXT, principal_user_id INTEGER, content_markdown TEXT NOT NULL, status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (inbox_id, segment_key)
      );
    `);
    rbSeed.close();

    const rbDb = createImDatabaseService({ imDatabasePath: rollbackFile, skipRuntimeLock: true });
    const rbRes = rbDb.initialize();
    assert.equal(rbRes.ok, false);
    rbDb.close();

    const rbVerify = new Database(rollbackFile);
    try {
      const connPerm = rbVerify.prepare("SELECT remote_permission_mode FROM im_connections WHERE connection_id = 'conn-rb'").get() as { remote_permission_mode: string };
      assert.equal(connPerm.remote_permission_mode, 'default');
      const inboxStatus = rbVerify.prepare("SELECT status FROM im_inbox WHERE inbox_id = 'inb-rb'").get() as { status: string };
      assert.equal(inboxStatus.status, 'received');
    } finally {
      rbVerify.close();
    }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
