import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import {
  closeConnection,
  initializeDatabase,
} from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import {
  clearBotEmbeddingProviderCache,
  fetchBotEmbeddingModels,
  getBotEmbeddingSettingsView,
  resetBotEmbeddingSettings,
  resolveBotEmbeddingMinCosine,
  resolveBotEmbeddingProvider,
  testBotEmbeddingConnection,
  updateBotEmbeddingSettings,
} from '../bot-embedding-settings.service.js';
import { createBotsRouter } from '../bots.routes.js';

const LOOPBACK_HOST = '127.0.0.1';
const OMLX_EMBED_URL = `http://${LOOPBACK_HOST}:8000/v1/embeddings`;
const OMLX_MODELS_URL = `http://${LOOPBACK_HOST}:8000/v1/models`;

const ENV_KEYS = [
  'CLOUDCLI_BOT_EMBEDDING_URL',
  'CLOUDCLI_BOT_EMBEDDING_MODEL',
  'CLOUDCLI_BOT_EMBEDDING_API_KEY',
  'CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS',
  'CLOUDCLI_BOT_EMBEDDING_MIN_COSINE',
] as const;

async function withIsolatedEmbeddingEnv(
  runTest: (ctx: {
    request: (method: string, url: string, body?: unknown) => Promise<{
      status: number;
      body: { success?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } };
    }>;
  }) => Promise<void>,
): Promise<void> {
  const prevDbPath = process.env.DATABASE_PATH;
  const prevEnv = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    prevEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-embed-settings-'));
  await mkdir(tempDir, { recursive: true });
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  await initializeDatabase();
  clearBotEmbeddingProviderCache();

  const app = express();
  app.use(express.json());
  app.use('/api/bots', createBotsRouter());
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode ?? 400).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    res.status(500).json({
      success: false,
      error: { message: error instanceof Error ? error.message : String(error) },
    });
  });

  const server = app.listen(0, LOOPBACK_HOST);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const baseUrl = `http://${LOOPBACK_HOST}:${address.port}`;

  const request = async (method: string, url: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}${url}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const parsed = (await response.json()) as {
      success?: boolean;
      data?: Record<string, unknown>;
      error?: { code?: string; message?: string };
    };
    return { status: response.status, body: parsed };
  };

  try {
    await runTest({ request });
  } finally {
    server.close();
    await once(server, 'close');
    clearBotEmbeddingProviderCache();
    closeConnection();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    for (const key of ENV_KEYS) {
      const value = prevEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

test('bot embedding settings falls back to 5 env vars, supports UI override/disable, redacts apiKey, and resets cleanly', async () => {
  await withIsolatedEmbeddingEnv(async ({ request }) => {
    // 1. Neither env nor UI configured -> source = 'none', defaults 8000 / 0.3.
    const emptyRes = await request('GET', '/api/bots/settings/embedding');
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(emptyRes.body.data?.settings, {
      enabled: false,
      endpointUrl: '',
      model: '',
      timeoutMs: 8000,
      minVectorCosine: 0.3,
      hasApiKey: false,
      apiKeyPreview: '',
      source: 'none',
      envConfigured: false,
    });
    assert.equal(resolveBotEmbeddingProvider(), null);

    // 2. Env vars configured -> source = 'env', redacts API key, resolves provider & cosine.
    process.env.CLOUDCLI_BOT_EMBEDDING_URL = OMLX_EMBED_URL;
    process.env.CLOUDCLI_BOT_EMBEDDING_MODEL = 'bge-m3-mlx-8bit';
    process.env.CLOUDCLI_BOT_EMBEDDING_API_KEY = 'sk-secret-env-9876';
    process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS = '12000';
    process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE = '0.42';

    const envView = getBotEmbeddingSettingsView();
    assert.equal(envView.source, 'env');
    assert.equal(envView.envConfigured, true);
    assert.equal(envView.enabled, true);
    assert.equal(envView.timeoutMs, 12000);
    assert.equal(envView.minVectorCosine, 0.42);
    assert.equal(envView.hasApiKey, true);
    assert.equal(envView.apiKeyPreview, 'sk-••••9876');
    assert.ok(!JSON.stringify(envView).includes('sk-secret-env-9876'));
    assert.equal(resolveBotEmbeddingProvider()?.modelId, 'bge-m3-mlx-8bit');
    assert.equal(resolveBotEmbeddingMinCosine(), 0.42);

    // 3. PUT UI override without apiKey preserves stored/env key and switches model/threshold live.
    const putRes = await request('PUT', '/api/bots/settings/embedding', {
      enabled: true,
      endpointUrl: OMLX_EMBED_URL,
      model: 'Qwen3-Embedding-0.6B-8bit',
      timeoutMs: 9500,
      minVectorCosine: 0.38,
    });
    assert.equal(putRes.status, 200);
    const uiSettings = putRes.body.data?.settings as Record<string, unknown>;
    assert.equal(uiSettings.source, 'ui');
    assert.equal(uiSettings.hasApiKey, true);
    assert.equal(uiSettings.apiKeyPreview, 'sk-••••9876');
    assert.equal(resolveBotEmbeddingProvider()?.modelId, 'Qwen3-Embedding-0.6B-8bit');
    assert.equal(resolveBotEmbeddingMinCosine(), 0.38);

    // 4. PUT with clearApiKey clears key; PUT with enabled=false disables even when env is set.
    const disabled = updateBotEmbeddingSettings({
      enabled: false,
      endpointUrl: OMLX_EMBED_URL,
      model: 'Qwen3-Embedding-0.6B-8bit',
      clearApiKey: true,
    });
    assert.equal(disabled.source, 'disabled');
    assert.equal(disabled.hasApiKey, false);
    assert.equal(disabled.apiKeyPreview, '');
    assert.equal(resolveBotEmbeddingProvider(), null);

    // 4b. Re-enabling on the same env origin without providing a new apiKey keeps the cleared state
    //     (never resurrects env.apiKey in views or probes).
    const reenabledWithoutKey = updateBotEmbeddingSettings({
      enabled: true,
      endpointUrl: OMLX_EMBED_URL,
      model: 'Qwen3-Embedding-0.6B-8bit',
    });
    assert.equal(reenabledWithoutKey.source, 'ui');
    assert.equal(reenabledWithoutKey.hasApiKey, false);
    assert.equal(reenabledWithoutKey.apiKeyPreview, '');

    let capturedProbeAuth: string | null = 'unset';
    const probeAfterClear = await testBotEmbeddingConnection(
      {
        endpointUrl: OMLX_EMBED_URL,
        model: 'Qwen3-Embedding-0.6B-8bit',
      },
      {
        fetchImpl: (async (_url, init) => {
          const headers = new Headers(init?.headers);
          capturedProbeAuth = headers.get('authorization');
          return new Response(
            JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      },
    );
    assert.equal(probeAfterClear.ok, true);
    assert.equal(capturedProbeAuth, null);

    // 4c. Setting an explicit UI apiKey restores auth; switching to a different origin drops it
    //     so credentials never leak across origins.
    const withUiKey = updateBotEmbeddingSettings({
      enabled: true,
      endpointUrl: OMLX_EMBED_URL,
      model: 'Qwen3-Embedding-0.6B-8bit',
      apiKey: 'sk-ui-override-5555',
    });
    assert.equal(withUiKey.hasApiKey, true);
    assert.equal(withUiKey.apiKeyPreview, 'sk-••••5555');

    const switchedOrigin = updateBotEmbeddingSettings({
      enabled: true,
      endpointUrl: `http://${LOOPBACK_HOST}:9999/v1/embeddings`,
      model: 'other-host-model',
    });
    assert.equal(switchedOrigin.hasApiKey, false);
    assert.equal(switchedOrigin.apiKeyPreview, '');

    // 5. DELETE resets UI override back to env vars.
    const delRes = await request('DELETE', '/api/bots/settings/embedding');
    assert.equal(delRes.status, 200);
    const resetSettings = delRes.body.data?.settings as Record<string, unknown>;
    assert.equal(resetSettings.source, 'env');
    assert.equal(resetSettings.model, 'bge-m3-mlx-8bit');
    assert.equal(resetSettings.minVectorCosine, 0.42);
    assert.equal(resetSettings.hasApiKey, true);
    assert.equal(resetSettings.apiKeyPreview, 'sk-••••9876');
    assert.equal(resolveBotEmbeddingProvider()?.modelId, 'bge-m3-mlx-8bit');

    assert.equal(resetBotEmbeddingSettings().source, 'env');
  });
});

test('testBotEmbeddingConnection and fetchBotEmbeddingModels report dimensions, errors, and parsed models', async () => {
  await withIsolatedEmbeddingEnv(async () => {
    const okResult = await testBotEmbeddingConnection(
      {
        endpointUrl: OMLX_EMBED_URL,
        model: 'bge-m3-mlx-8bit',
      },
      {
        fetchImpl: (async () => new Response(
          JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
      },
    );
    assert.equal(okResult.ok, true);
    assert.equal(okResult.dimensions, 4);
    assert.equal(okResult.model, 'bge-m3-mlx-8bit');

    const failResult = await testBotEmbeddingConnection(
      {
        endpointUrl: OMLX_EMBED_URL,
        model: 'missing-model',
      },
      {
        fetchImpl: (async () => new Response('not found', { status: 404 })) as typeof fetch,
      },
    );
    assert.equal(failResult.ok, false);
    assert.match(failResult.error ?? '', /404/);

    let requestedUrl = '';
    const modelsResult = await fetchBotEmbeddingModels(
      {
        endpointUrl: OMLX_EMBED_URL,
      },
      {
        fetchImpl: (async (url) => {
          requestedUrl = String(url);
          return new Response(
            JSON.stringify({
              data: [
                { id: 'bge-m3-mlx-8bit' },
                { id: 'Qwen3-Embedding-0.6B-8bit' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      },
    );
    assert.equal(requestedUrl, OMLX_MODELS_URL);
    assert.deepEqual(modelsResult.models, ['bge-m3-mlx-8bit', 'Qwen3-Embedding-0.6B-8bit']);
  });
});
