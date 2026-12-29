import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  botTelemetryDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
} from '@/modules/database/index.js';
import type { BotMetricsResponse } from '@/shared/types.js';

import {
  flushBotTelemetry,
  getBotMetrics,
  recordBotMetric,
  resetBotTelemetryForTests,
} from '../bot-telemetry.service.js';
import { createBotsRouter } from '../bots.routes.js';
import { botsService } from '../bots.service.js';

async function withTelemetryEnv(run: (ctx: { projectPath: string; tempDir: string }) => Promise<void> | void) {
  const prevDb = process.env.DATABASE_PATH;
  const prevEmb = process.env.CLOUDCLI_BOT_EMBEDDING_URL;
  const prevHttp = process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_URL;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-telemetry-'));
  const projectPath = path.join(tempDir, 'ws');
  closeConnection();
  resetBotTelemetryForTests();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  delete process.env.CLOUDCLI_BOT_EMBEDDING_URL;
  delete process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_URL;
  await initializeDatabase();
  projectsDb.createProjectPath(projectPath, 'Telemetry WS');
  try {
    await run({ projectPath, tempDir });
  } finally {
    resetBotTelemetryForTests();
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevEmb === undefined) delete process.env.CLOUDCLI_BOT_EMBEDDING_URL;
    else process.env.CLOUDCLI_BOT_EMBEDDING_URL = prevEmb;
    if (prevHttp === undefined) delete process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_URL;
    else process.env.CLOUDCLI_BOT_EXTERNAL_MEMORY_URL = prevHttp;
    await rm(tempDir, { recursive: true, force: true });
  }
}

test('recordBotMetric micro-batches counts/durations, computes rates, scopes by botId, and purges rows older than 90 days', async () => {
  await withTelemetryEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: 'TelemetryBot' });
    const nowMs = Date.parse('2026-12-29T12:00:00Z');

    // Insert one stale row older than 90 days to verify retention cleanup.
    botTelemetryDb.upsertDeltas([{
      dayUtc: '2026-08-01',
      botId: bot.botId,
      metricKey: 'dream.completed',
      count: 99,
      durationSumMs: 0,
      durationMaxMs: 0,
    }], nowMs);

    recordBotMetric('dream.trigger.scheduled', { botId: bot.botId, nowMs });
    recordBotMetric('dream.trigger.manual', { botId: bot.botId, nowMs });
    recordBotMetric('dream.completed', { botId: bot.botId, durationMs: 1200, nowMs });
    recordBotMetric('dream.proposal_created', { botId: bot.botId, nowMs });
    recordBotMetric('dream.proposal_applied', { botId: bot.botId, nowMs });
    recordBotMetric('dream.proposal_dismissed', { botId: bot.botId, nowMs });
    recordBotMetric('dream.safety_blocked', { botId: bot.botId, nowMs });

    recordBotMetric('agenda.item_created', { botId: bot.botId, count: 2, nowMs });
    recordBotMetric('agenda.item_completed', { botId: bot.botId, nowMs });
    recordBotMetric('agenda.item_dropped', { botId: bot.botId, nowMs });
    recordBotMetric('agenda.check_run', { botId: bot.botId, count: 4, durationMs: 800, nowMs });
    recordBotMetric('agenda.check_finding_waiting_user', { botId: bot.botId, nowMs });
    recordBotMetric('agenda.check_finding_completed', { botId: bot.botId, nowMs });
    recordBotMetric('agenda.check_silent_defer', { botId: bot.botId, count: 2, nowMs });

    recordBotMetric('memory.recall.warm.total', { botId: bot.botId, count: 4, nowMs });
    recordBotMetric('memory.recall.warm.hit', { botId: bot.botId, count: 3, nowMs });
    recordBotMetric('memory.recall.warm.timeout', { botId: bot.botId, nowMs });
    recordBotMetric('memory.write.auto_consolidator', { botId: bot.botId, count: 4, nowMs });
    recordBotMetric('memory.undo.auto_consolidator', { botId: bot.botId, nowMs });
    recordBotMetric('memory.undo.dream', { botId: bot.botId, nowMs });
    recordBotMetric('memory.user_invalidate', { botId: bot.botId, nowMs });

    recordBotMetric('embedding.query', { durationMs: 100, nowMs });
    recordBotMetric('embedding.query_degraded', { durationMs: 300, nowMs });
    recordBotMetric('external_memory.http.recall', { botId: bot.botId, durationMs: 120, nowMs });
    recordBotMetric('external_memory.http.degraded', { botId: bot.botId, durationMs: 600, nowMs });

    const metrics = getBotMetrics({ days: 30, nowMs });
    assert.equal(metrics.storageScope, 'local_only');
    assert.equal(metrics.retentionDays, 90);
    assert.equal(metrics.adoption.activeBots, 1);
    assert.equal(metrics.dream.triggers.scheduled, 1);
    assert.equal(metrics.dream.triggers.manual, 1);
    assert.equal(metrics.dream.outcomes.completed, 1, 'stale row older than 90d must be purged');
    assert.equal(metrics.dream.outcomes.proposalDismissed, 1);
    assert.equal(metrics.dream.outcomes.safetyBlocked, 1);
    assert.equal(metrics.agenda.checks.effectiveFindingRate, 0.5);
    assert.equal(metrics.agenda.checks.silentDeferRate, 0.5);
    assert.equal(metrics.memory.recall.warm.hitRate, 0.75);
    assert.equal(metrics.memory.recall.warm.timeoutRate, 0.25);
    assert.equal(metrics.memory.undo.total, 2);
    assert.equal(metrics.memory.undo.autoConsolidatorUndoRate, 0.25);
    assert.equal(metrics.retrieval.embedding.queryCount, 2);
    assert.equal(metrics.retrieval.embedding.queryDegradedRate, 0.5);
    assert.equal(metrics.retrieval.embedding.queryAvgMs, 200);
    assert.equal(metrics.retrieval.embedding.queryMaxMs, 300);
    assert.equal(metrics.retrieval.externalMemory.http.count, 2);
    assert.equal(metrics.retrieval.externalMemory.http.degradedRate, 0.5);
    assert.equal(metrics.retrieval.externalMemory.http.avgMs, 360);
    assert.equal(metrics.retrieval.externalMemory.http.maxMs, 600);

    // Scoped query excludes global embedding rows.
    const scoped = getBotMetrics({ days: 7, botId: bot.botId, nowMs });
    assert.equal(scoped.retrieval.embedding.queryCount, 0);
    assert.equal(scoped.dream.outcomes.completed, 1);
    const other = getBotMetrics({ days: 7, botId: 'non-existent-bot', nowMs });
    assert.equal(other.dream.outcomes.completed, 0);
  });
});

test('flushBotTelemetry fails open when DB is unavailable or upsert fails', async () => {
  resetBotTelemetryForTests();
  closeConnection();

  recordBotMetric('dream.completed', { botId: 'bot-no-db' });
  assert.doesNotThrow(() => flushBotTelemetry());
  const empty = getBotMetrics({ days: 7 });
  assert.equal(empty.dream.outcomes.completed, 0);

  await withTelemetryEnv(async () => {
    getConnection().exec(`
      CREATE TEMP TRIGGER fail_bot_telemetry BEFORE INSERT ON bot_telemetry_daily
      BEGIN SELECT RAISE(ABORT, 'disk full'); END;
    `);
    recordBotMetric('dream.failed', { botId: 'bot-err' });
    assert.doesNotThrow(() => flushBotTelemetry());
  });
});

test('GET /api/bots/metrics validates days query and serves aggregated local telemetry', async () => {
  await withTelemetryEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: 'RouteBot' });
    recordBotMetric('memory.mcp.read', { botId: bot.botId, count: 3 });
    recordBotMetric('memory.mcp.read_found', { botId: bot.botId, count: 2 });

    const app = express();
    app.use('/api/bots', createBotsRouter());
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const status = typeof (err as { statusCode?: number })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
      res.status(status).json({ success: false, error: err instanceof Error ? err.message : String(err) });
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}/api/bots`;

    try {
      const badRes = await fetch(`${base}/metrics?days=14`);
      assert.equal(badRes.status, 400);

      const okRes = await fetch(`${base}/metrics?days=7&botId=${encodeURIComponent(bot.botId)}`);
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { success: boolean; data: { metrics: BotMetricsResponse } };
      assert.equal(body.success, true);
      assert.equal(body.data.metrics.windowDays, 7);
      assert.equal(body.data.metrics.memory.mcpTools.read, 3);
      assert.equal(body.data.metrics.memory.mcpTools.readFound, 2);
      assert.equal(body.data.metrics.storageScope, 'local_only');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
