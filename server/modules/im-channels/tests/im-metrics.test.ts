/**
 * Unit & integration tests for IM operational metrics (`im-metrics.service.ts`),
 * `im.db` schema v8 → v9 migration, `setConnectionStatus` timestamps, dispatcher/router
 * instrumentation, and the backward-compatible `GET /api/im-channels/health` extension.
 */

import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';
import type { ImOpsMetricsSnapshot } from '@/shared/types.js';

import type { ImOutboundSendResult } from '../im-connection-manager.service.js';
import { createImDatabaseService } from '../im-database.service.js';
import { createImMetricsService } from '../im-metrics.service.js';
import { createImChannelsModule } from '../index.js';

function seedV8Database(filePath: string): void {
  const seed = new Database(filePath);
  seed.exec(`
    CREATE TABLE im_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO im_schema_migrations (version, applied_at) VALUES (8, '2026-12-28T00:00:00.000Z');
    CREATE TABLE im_connections (
      connection_id TEXT PRIMARY KEY, platform TEXT NOT NULL, display_name TEXT NOT NULL,
      external_installation_id TEXT NOT NULL, workspace_id TEXT NOT NULL, bot_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'disconnected', last_error TEXT,
      credential_ref TEXT NOT NULL, credential_mask TEXT NOT NULL, group_mode TEXT NOT NULL DEFAULT 'disabled',
      allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]', remote_permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
      model_mode TEXT NOT NULL DEFAULT 'bot_default', custom_provider TEXT, custom_model TEXT, custom_effort TEXT,
      approval_timeout_ms INTEGER NOT NULL DEFAULT 600000, max_queue_depth INTEGER NOT NULL DEFAULT 5,
      inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000, config_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (platform, external_installation_id)
    );
    INSERT INTO im_connections (
      connection_id, platform, display_name, external_installation_id, workspace_id,
      bot_id, enabled, status, credential_ref, credential_mask, created_at, updated_at
    ) VALUES (
      'conn-v8', 'slack', 'Legacy v8', 'T8:c1', 'T8', 'bot-8', 1, 'disconnected',
      'ref-8', 'mask-8', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z'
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
    CREATE TABLE im_outbox (
      outbox_id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL, connection_id TEXT NOT NULL, run_id TEXT,
      segment_key TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT, target_message_ts TEXT,
      external_user_id TEXT, principal_user_id INTEGER, content_markdown TEXT NOT NULL, status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (inbox_id, segment_key)
    );
    CREATE TABLE im_identity_bindings (
      binding_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
      external_user_id TEXT NOT NULL, principal_user_id INTEGER NOT NULL, scope TEXT NOT NULL DEFAULT 'dm_only',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (connection_id, workspace_id, external_user_id)
    );
    CREATE TABLE im_conversations (
      conversation_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
      channel_id TEXT NOT NULL, conversation_kind TEXT NOT NULL, canonical_thread_key TEXT NOT NULL,
      bot_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (connection_id, canonical_thread_key)
    );
    CREATE TABLE im_session_intents (
      session_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, canonical_thread_key TEXT NOT NULL,
      bot_id TEXT NOT NULL, inbox_id TEXT, status TEXT NOT NULL DEFAULT 'creating', created_at INTEGER NOT NULL
    );
    CREATE TABLE im_sdk_state (
      namespace TEXT NOT NULL, state_key TEXT NOT NULL, state_value TEXT NOT NULL,
      expires_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (namespace, state_key)
    );
  `);
  seed.close();
}

test('im.db migrates v8 → v9 atomically and tracks last_connected_at / last_disconnected_at transitions', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-metrics-v9-'));
  const file = path.join(root, 'im.db');
  seedV8Database(file);

  const db = createImDatabaseService({ imDatabasePath: file, skipRuntimeLock: true });
  try {
    assert.equal(db.initialize().ok, true);

    const raw = new Database(file);
    try {
      const version = raw.prepare('SELECT MAX(version) AS v FROM im_schema_migrations').get() as { v: number };
      assert.equal(version.v, 9);
      const cols = raw.pragma('table_info(im_connections)') as Array<{ name: string }>;
      assert.equal(cols.some((c) => c.name === 'last_connected_at'), true);
      assert.equal(cols.some((c) => c.name === 'last_disconnected_at'), true);
      const inboxIdx = raw.pragma('index_list(im_inbox)') as Array<{ name: string }>;
      assert.equal(inboxIdx.some((i) => i.name === 'idx_im_inbox_active_snapshot'), true);
      const hourlyIdx = raw.pragma('index_list(im_metrics_hourly)') as Array<{ name: string }>;
      assert.equal(hourlyIdx.some((i) => i.name === 'idx_im_metrics_hourly_hour'), true);
    } finally {
      raw.close();
    }

    // Transition checks
    db.setConnectionStatus('conn-v8', 'connecting', null);
    let conn = db.getConnectionById('conn-v8')!;
    assert.equal(conn.last_connected_at, null);
    assert.equal(conn.last_disconnected_at, null);

    db.setConnectionStatus('conn-v8', 'connected', null);
    conn = db.getConnectionById('conn-v8')!;
    assert.ok(conn.last_connected_at);
    const firstConnectedAt = conn.last_connected_at;
    assert.equal(conn.last_disconnected_at, null);

    // Repeating 'connected' must not overwrite last_connected_at
    await new Promise((resolve) => setTimeout(resolve, 10));
    db.setConnectionStatus('conn-v8', 'connected', null);
    assert.equal(db.getConnectionById('conn-v8')!.last_connected_at, firstConnectedAt);

    // Transition connected -> error writes last_disconnected_at
    db.setConnectionStatus('conn-v8', 'error', 'socket dropped');
    conn = db.getConnectionById('conn-v8')!;
    assert.ok(conn.last_disconnected_at);
    const firstDisconnectedAt = conn.last_disconnected_at;

    // Transition connecting -> disconnected also updates last_disconnected_at
    await new Promise((resolve) => setTimeout(resolve, 10));
    db.setConnectionStatus('conn-v8', 'connecting', null);
    assert.equal(db.getConnectionById('conn-v8')!.last_disconnected_at, firstDisconnectedAt);
    db.setConnectionStatus('conn-v8', 'disconnected', null);
    const secondDisconnectedAt = db.getConnectionById('conn-v8')!.last_disconnected_at;
    assert.ok(secondDisconnectedAt && secondDisconnectedAt >= firstDisconnectedAt);

    // Transition disconnected -> disabled leaves last_disconnected_at intact
    db.setConnectionStatus('conn-v8', 'disabled', null);
    assert.equal(db.getConnectionById('conn-v8')!.last_disconnected_at, secondDisconnectedAt);

    // Rollback verification when v9 migration fails
    const rbFile = path.join(root, 'im-rb.db');
    seedV8Database(rbFile);
    const rbSeed = new Database(rbFile);
    rbSeed.exec(`
      CREATE TRIGGER fail_v9 BEFORE INSERT ON im_schema_migrations WHEN NEW.version = 9
      BEGIN SELECT RAISE(ABORT, 'simulated v9 failure'); END;
    `);
    rbSeed.close();
    const rbDb = createImDatabaseService({ imDatabasePath: rbFile, skipRuntimeLock: true });
    assert.equal(rbDb.initialize().ok, false);
    rbDb.close();

    const rbCheck = new Database(rbFile);
    try {
      const version = rbCheck.prepare('SELECT MAX(version) AS v FROM im_schema_migrations').get() as { v: number };
      assert.equal(version.v, 8);
      const cols = rbCheck.pragma('table_info(im_connections)') as Array<{ name: string }>;
      assert.equal(cols.some((c) => c.name === 'last_connected_at'), false);
    } finally {
      rbCheck.close();
    }
  } finally {
    db.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('im-metrics computes realtime snapshots, 1h/24h windows across restart, retention purge, latency percentiles, and fail-open', async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);

  let fakeNow = Date.parse('2026-12-29T10:00:00.000Z');
  const metrics = createImMetricsService({ db, now: () => fakeNow });

  try {
    const connA = db.createConnection({
      platform: 'slack',
      displayName: 'Conn A',
      externalInstallationId: 'T:A',
      workspaceId: 'T',
      botId: 'bot-a',
      credentialRef: 'ref-a',
      credentialMask: 'mask-a',
    });
    const connB = db.createConnection({
      platform: 'slack',
      displayName: 'Conn B',
      externalInstallationId: 'T:B',
      workspaceId: 'T',
      botId: 'bot-b',
      credentialRef: 'ref-b',
      credentialMask: 'mask-b',
    });

    // Seed active inbox & outbox rows (plus completed/sent rows that must be excluded)
    const mkInbox = (id: string, connId: string, botId: string, status: string) => {
      db.insertInboxIdempotent({
        inboxId: id,
        connectionId: connId,
        idempotencyKey: `k-${id}`,
        workspaceId: 'T',
        channelId: 'D1',
        replyThreadTs: null,
        externalUserId: 'U1',
        principalUserId: 1,
        canonicalThreadKey: `dm:T:D1:${id}`,
        botId,
        promptText: 'hi',
        configVersionAtAccept: 1,
        expiresAt: fakeNow + 600_000,
      });
      if (status === 'running') {
        db.claimNextQueuedInboxForBot(botId);
        db.markInboxEngineLaunched(id);
      } else if (status === 'needs_reconciliation') {
        db.markInboxTerminal(id, 'needs_reconciliation', 'MID_RUN', 'crash');
      } else if (status === 'completed') {
        db.markInboxTerminal(id, 'completed');
      }
    };
    mkInbox('inb-a-q', connA.connection_id, 'bot-a', 'queued');
    mkInbox('inb-a-nr', connA.connection_id, 'bot-a', 'needs_reconciliation');
    mkInbox('inb-a-done', connA.connection_id, 'bot-a', 'completed');
    db.insertAwaitingInstructionIdempotent({
      inboxId: 'inb-b-await',
      connectionId: connB.connection_id,
      idempotencyKey: 'k-await',
      workspaceId: 'T',
      channelId: 'D2',
      replyThreadTs: null,
      externalUserId: 'U2',
      principalUserId: 1,
      canonicalThreadKey: 'dm:T:D2:U2',
      botId: 'bot-b',
      boundSessionId: null,
      promptText: '[文件 1]',
      attachmentCount: 1,
      configVersionAtAccept: 1,
      expiresAt: fakeNow + 600_000,
      reminderDelayMs: 60_000,
    });

    const outPending = db.enqueueOutboxIdempotent({
      inboxId: 'inb-a-q',
      connectionId: connA.connection_id,
      segmentKey: 'final:0',
      channelId: 'D1',
      threadTs: null,
      contentMarkdown: 'p',
    });
    assert.ok(outPending.row);
    const outUncertain = db.enqueueOutboxIdempotent({
      inboxId: 'inb-a-nr',
      connectionId: connA.connection_id,
      segmentKey: 'final:0',
      channelId: 'D1',
      threadTs: null,
      contentMarkdown: 'u',
    });
    const outPerm = db.enqueueOutboxIdempotent({
      inboxId: 'inb-b-await',
      connectionId: connB.connection_id,
      segmentKey: 'final:0',
      channelId: 'D2',
      threadTs: null,
      contentMarkdown: 'f',
    });
    const outSent = db.enqueueOutboxIdempotent({
      inboxId: 'inb-a-done',
      connectionId: connA.connection_id,
      segmentKey: 'final:0',
      channelId: 'D1',
      threadTs: null,
      contentMarkdown: 's',
    });
    // Claim rows into 'sending' so state guards allow transitioning to uncertain/failed_permanent/sent.
    db.claimDueOutbox(10, fakeNow);
    db.markOutboxUncertain(outUncertain.row.outbox_id, 'timeout');
    db.markOutboxFailedPermanent(outPerm.row.outbox_id, 'invalid_auth');
    db.markOutboxSent(outSent.row.outbox_id, 'ts-1');
    // Re-add one pending row for connA (claimDueOutbox moved outPending to 'sending').
    db.scheduleOutboxRetry(outPending.row.outbox_id, fakeNow + 60_000, 'retry');

    // Empty latency summary before samples
    let snap = metrics.getSnapshot({
      visibleConnections: [connA, connB],
      isTransportActive: (id) => id === connA.connection_id,
    })!;
    assert.deepEqual(snap.windows['1h'].queueWaitLatency, {
      sampleCount: 0,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
    });
    assert.deepEqual(snap.realtime.inboxTotal, {
      queued: 1,
      awaitingInstruction: 1,
      dispatching: 0,
      running: 0,
      needsReconciliation: 1,
    });
    assert.deepEqual(snap.realtime.outboxTotal, {
      pending: 1,
      sending: 0,
      uncertain: 1,
      failedPermanent: 1,
    });
    assert.equal(snap.realtime.byConnection.find((c) => c.connectionId === connA.connection_id)?.transportActive, true);
    assert.equal(snap.realtime.byConnection.find((c) => c.connectionId === connB.connection_id)?.transportActive, false);
    assert.equal(snap.realtime.byBot.length, 2);

    // Record 8-day-old event (must be purged), 2-hour-old events (must survive restart in 24h only)
    const eightDaysAgo = fakeNow - 8 * 24 * 3600_000;
    metrics.recordInboxAccepted(connA.connection_id, 'bot-a', 5, eightDaysAgo);
    const twoHoursAgo = fakeNow - 2 * 3600_000;
    metrics.recordInboxAccepted(connA.connection_id, 'bot-a', 4, twoHoursAgo);
    metrics.recordInboxMerged(connA.connection_id, 'bot-a', 1, twoHoursAgo);
    metrics.recordOutboxAttempt(connA.connection_id, 'bot-a', 2, twoHoursAgo);
    metrics.recordOutboxRateLimited(connA.connection_id, 'bot-a', 1, twoHoursAgo);
    metrics.flush();

    // Simulate process restart with a fresh collector instance
    const restarted = createImMetricsService({ db, now: () => fakeNow });
    restarted.recordInboxAccepted(connA.connection_id, 'bot-a', 2, fakeNow);
    restarted.recordInboxMerged(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordSupersededRequeued(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordSupersededTerminal(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordCoalesceBounced(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordFairnessSkipped(connA.connection_id, 'bot-a', 2, fakeNow);
    restarted.recordOutboxAttempt(connA.connection_id, 'bot-a', 3, fakeNow);
    restarted.recordOutboxSent(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordOutboxRetry(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordOutboxUncertain(connA.connection_id, 'bot-a', 1, fakeNow);
    restarted.recordOutboxFailedPermanent(connA.connection_id, 'bot-a', 1, fakeNow);

    // 20 deterministic latency samples: 10..200
    for (let i = 1; i <= 20; i += 1) {
      restarted.recordTurnStarted(connA.connection_id, 'bot-a', i * 10, fakeNow);
      restarted.recordTurnCompleted(connA.connection_id, 'bot-a', i * 100, fakeNow);
    }

    snap = restarted.getSnapshot({
      visibleConnections: [connA],
      isTransportActive: () => true,
    })!;
    // 1h only has recent counts (2), 24h has 2h-ago (4) + recent (2) = 6 (8d-ago purged!)
    assert.equal(snap.windows['1h'].inboxAccepted, 2);
    assert.equal(snap.windows['1h'].inboxMerged, 1);
    assert.equal(snap.windows['1h'].coalesceRate, 0.5);
    assert.equal(snap.windows['24h'].inboxAccepted, 6);
    assert.equal(snap.windows['24h'].inboxMerged, 2);
    assert.equal(snap.windows['24h'].outboxAttempts, 5);
    assert.equal(snap.windows['24h'].outboxRateLimited, 1);
    assert.equal(snap.windows['24h'].outboxRateLimitRate, 0.2);
    assert.equal(snap.windows['1h'].outboxRetryRate, 1 / 3);
    assert.equal(snap.windows['1h'].supersededRequeued, 1);
    assert.equal(snap.windows['1h'].supersededTerminal, 1);
    assert.equal(snap.windows['1h'].coalesceBounced, 1);
    assert.equal(snap.windows['1h'].fairnessSkipped, 2);
    assert.deepEqual(snap.windows['1h'].queueWaitLatency, {
      sampleCount: 20,
      p50Ms: 100,
      p95Ms: 190,
      maxMs: 200,
    });
    assert.deepEqual(snap.windows['1h'].turnDurationLatency, {
      sampleCount: 20,
      p50Ms: 1000,
      p95Ms: 1900,
      maxMs: 2000,
    });

    // Ring buffer caps: 512 for 1h, 1024 for 24h
    for (let i = 0; i < 1100; i += 1) {
      restarted.recordTurnFailed(connA.connection_id, 'bot-a', i, fakeNow);
    }
    snap = restarted.getSnapshot({
      visibleConnections: [connA],
      isTransportActive: () => true,
    })!;
    assert.equal(snap.windows['1h'].turnDurationLatency.sampleCount, 512);
    assert.equal(snap.windows['24h'].turnDurationLatency.sampleCount, 1024);

    // Fail-open when upsert throws (logs throttled warn, keeps unflushed delta in 24h)
    const warnMock = t.mock.method(console, 'warn', () => undefined);
    const failUpsert = t.mock.method(db, 'upsertMetricsHourlyDeltas', () => {
      throw new Error('disk full');
    });
    restarted.recordInboxAccepted(connA.connection_id, 'bot-a', 3, fakeNow);
    assert.doesNotThrow(() => restarted.flush());
    assert.doesNotThrow(() => restarted.flush());
    assert.equal(warnMock.mock.callCount(), 1);
    snap = restarted.getSnapshot({
      visibleConnections: [connA],
      isTransportActive: () => true,
    })!;
    assert.equal(snap.windows['24h'].inboxAccepted, 9);
    failUpsert.mock.restore();

    // Unhealthy DB returns null snapshot and never throws on record/flush
    db.close();
    assert.doesNotThrow(() => restarted.recordInboxAccepted(connA.connection_id, 'bot-a', 1));
    assert.doesNotThrow(() => restarted.flush());
    assert.equal(
      restarted.getSnapshot({ visibleConnections: [connA], isTransportActive: () => false }),
      null,
    );
  } finally {
    db.close();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
  }
});

test('GET /api/im-channels/health keeps backward compatibility, supports ?includeMetrics=0, filters by principal, and wires router/dispatcher metrics', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-metrics-http-'));
  const workspaceDir = path.join(tempDir, 'ws');
  await fsp.mkdir(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();

  const owner = userDb.createUser('owner-metrics', 'hash');
  const ownerId = Number(owner.id);
  const member = userDb.createUser('member-metrics', 'hash');
  const memberId = Number(member.id);

  const projectRes = projectsDb.createProjectPath(workspaceDir, 'IM Metrics Proj');
  assert.ok(projectRes.project);
  const bot = botsService.createBot({
    projectPath: projectRes.project.project_path,
    name: 'MetricsBot',
    defaultProvider: 'codex',
    permissionMode: 'default',
    soulPrompt: 'Helper',
  });

  const botsRuntime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => false,
    titleGenerator: null,
  });

  let nextSendResult: ImOutboundSendResult = { ok: true, messageTs: 'ts-ok' };
  const fakeTransportFactory = () => ({
    start: async () => undefined,
    stop: async () => undefined,
    postMessage: async () => nextSendResult,
    editMessage: async () => nextSendResult,
    addReaction: async () => ({ ok: true }),
    removeReaction: async () => ({ ok: true }),
  });

  const imModule = createImChannelsModule({
    imDatabasePath: ':memory:',
    credentialsFilePath: path.join(tempDir, 'im-creds.json'),
    skipRuntimeLock: true,
    installMode: 'git',
    botsRuntime,
    transportFactory: fakeTransportFactory,
    runtime: {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      run: async () => ({ terminalStatus: 'completed' }),
      abort: async () => true,
      stopBackgroundTask: async () => false,
      steer: async () => false,
      askSideQuestion: async () => ({ status: 'done' as const, answer: '' }),
    } as unknown as Parameters<typeof createImChannelsModule>[0]['runtime'],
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

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const uid = Number(req.header('x-test-user-id') ?? ownerId);
    (req as express.Request & { user?: { id: number } }).user = { id: uid };
    next();
  });
  app.use('/api/im-channels', imModule.router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/api/im-channels`;

  try {
    // Before DB initialization: health is disabled_error and metrics is null
    const unhealthyRes = await fetch(`${baseUrl}/health`, {
      headers: { 'x-test-user-id': String(ownerId) },
    });
    assert.equal(unhealthyRes.status, 200);
    const unhealthyBody = await unhealthyRes.json() as {
      health: { status: string; autoConnectEnabled: boolean; reason?: string };
      metrics: ImOpsMetricsSnapshot | null;
    };
    assert.equal(unhealthyBody.health.status, 'disabled_error');
    assert.equal(unhealthyBody.metrics, null);

    assert.equal((await imModule.startup()).ok, true);

    const savedCreds = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-owner-token',
      appToken: 'xapp-owner-token',
    });
    const conn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Owner Slack',
      externalInstallationId: 'T:owner',
      workspaceId: 'T',
      botId: bot.botId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
    });
    imModule.db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T',
      externalUserId: 'U_OWNER',
      principalUserId: ownerId,
    });
    await imModule.connectionManager.startConnection(conn.connection_id);

    // Inbound event accepted + duplicate ignored + 2 awaiting_instruction file batches absorbed by a text message
    await imModule.conversationRouter.handleInboundEvent({
      platform: 'slack',
      connectionId: conn.connection_id,
      workspaceId: 'T',
      channelId: 'D1',
      replyThreadTs: null,
      eventId: 'ev-1',
      messageTs: '100.1',
      externalUserId: 'U_OWNER',
      text: 'first msg',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    await imModule.conversationRouter.handleInboundEvent({
      platform: 'slack',
      connectionId: conn.connection_id,
      workspaceId: 'T',
      channelId: 'D1',
      replyThreadTs: null,
      eventId: 'ev-file-1',
      messageTs: '100.2',
      externalUserId: 'U_OWNER',
      text: '[文件 1]',
      hasInstruction: false,
      hasFileAttachment: true,
      attachmentCount: 1,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    await imModule.conversationRouter.handleInboundEvent({
      platform: 'slack',
      connectionId: conn.connection_id,
      workspaceId: 'T',
      channelId: 'D1',
      replyThreadTs: null,
      eventId: 'ev-file-2',
      messageTs: '100.3',
      externalUserId: 'U_OWNER',
      text: '[文件 1]',
      hasInstruction: false,
      hasFileAttachment: true,
      attachmentCount: 1,
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    await imModule.conversationRouter.handleInboundEvent({
      platform: 'slack',
      connectionId: conn.connection_id,
      workspaceId: 'T',
      channelId: 'D1',
      replyThreadTs: null,
      eventId: 'ev-absorb-text',
      messageTs: '100.4',
      externalUserId: 'U_OWNER',
      text: 'please summarize both files',
      isDM: true,
      isSelf: false,
      isSystemChange: false,
    });
    // Wait for dispatcher to settle the synthetic `ctrl_test_out` row; save real creds so transport starts.
    const out = imModule.db.enqueueOutboxIdempotent({
      inboxId: 'ctrl_test_out',
      connectionId: conn.connection_id,
      segmentKey: 'final:0',
      channelId: 'D1',
      threadTs: null,
      externalUserId: 'U_OWNER',
      principalUserId: ownerId,
      contentMarkdown: 'hello',
    });
    nextSendResult = { ok: false, rateLimited: true, permanent: false, retryAfterMs: 10, error: 'rate_limited' };
    await imModule.dispatcher.processOutboxOnce();
    assert.ok(out.row);

    // Owner sees connection & metrics
    const ownerRes = await fetch(`${baseUrl}/health`, {
      headers: { 'x-test-user-id': String(ownerId) },
    });
    assert.equal(ownerRes.status, 200);
    const ownerBody = await ownerRes.json() as {
      health: { status: string; autoConnectEnabled: boolean; reason?: string };
      metrics: ImOpsMetricsSnapshot;
    };
    assert.equal(ownerBody.health.status, 'disabled_by_env');
    assert.equal(ownerBody.health.autoConnectEnabled, false);
    assert.equal(ownerBody.metrics.realtime.byConnection.length, 1);
    assert.equal(ownerBody.metrics.realtime.byConnection[0]?.displayName, 'Owner Slack');
    // 1 plain + 2 awaiting_instruction files + 1 absorbing text = 4 accepted, 2 merged (coalesceRate = 0.5 <= 1)
    assert.equal(ownerBody.metrics.windows['1h'].inboxAccepted, 4);
    assert.equal(ownerBody.metrics.windows['1h'].inboxMerged, 2);
    assert.equal(ownerBody.metrics.windows['1h'].coalesceRate, 0.5);
    assert.equal(ownerBody.metrics.windows['1h'].outboxAttempts, 1);
    assert.equal(ownerBody.metrics.windows['1h'].outboxRateLimited, 1);
    assert.equal(ownerBody.metrics.windows['1h'].outboxRetries, 1);
    assert.equal(ownerBody.metrics.windows['1h'].outboxRateLimitRate, 1);

    // `?includeMetrics=0` returns strictly `{ health }`
    const minimalRes = await fetch(`${baseUrl}/health?includeMetrics=0`, {
      headers: { 'x-test-user-id': String(ownerId) },
    });
    const minimalBody = await minimalRes.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(minimalBody), ['health']);

    // Non-owner cannot see owner-only connection or its counts
    const memberRes = await fetch(`${baseUrl}/health`, {
      headers: { 'x-test-user-id': String(memberId) },
    });
    const memberBody = await memberRes.json() as {
      health: { status: string };
      metrics: ImOpsMetricsSnapshot;
    };
    assert.equal(memberBody.metrics.realtime.byConnection.length, 0);
    assert.equal(memberBody.metrics.realtime.byBot.length, 0);
    assert.equal(memberBody.metrics.windows['1h'].inboxAccepted, 0);
    assert.equal(memberBody.metrics.windows['1h'].outboxAttempts, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await imModule.shutdown();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});
