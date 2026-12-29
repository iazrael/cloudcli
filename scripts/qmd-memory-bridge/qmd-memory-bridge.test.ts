import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  createQmdExternalMemoryProvider,
  readEnvQmdExternalMemoryConfig,
} from './qmd-provider.js';
import { createQmdBridgeServer } from './server.js';

async function startServer(server: http.Server): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('standalone QMD memory bridge serves /health, /recall, and /read with auth and URI guards', async () => {
  const qmdRequests: Array<{ url: string; body: string; auth?: string }> = [];
  const fakeQmd = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      qmdRequests.push({ url: req.url ?? '/', body, auth: req.headers.authorization });

      if (req.url === '/query') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                file: 'qmd://nexus-kb/runbooks/sqlite-wal.md',
                title: 'SQLite WAL Runbook',
                snippet: 'Use WAL mode with busy_timeout to avoid transient lock errors.',
                score: 0.91,
              },
              {
                file: 'qmd://forbidden-kb/secret.md',
                title: 'Forbidden',
                snippet: 'Must be filtered by allowlist',
                score: 0.99,
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/mcp') {
        const parsed = JSON.parse(body) as {
          params?: { arguments?: { file?: string } };
        };
        const file = parsed.params?.arguments?.file;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (file === 'qmd://nexus-kb/runbooks/sqlite-wal.md') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [
                  {
                    type: 'text',
                    text: '1: # SQLite WAL Runbook\n2: Always enable busy_timeout=5000.\n3: Keep writes short.',
                  },
                ],
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Document not found' }],
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  const qmd = await startServer(fakeQmd);
  const provider = createQmdExternalMemoryProvider({
    baseUrl: qmd.baseUrl,
    collections: ['nexus-kb'],
    searchMode: 'lex',
    apiKey: 'upstream-qmd-secret',
    throwOnError: true,
  });
  const bridge = await startServer(
    createQmdBridgeServer({
      provider,
      apiKey: 'bridge-secret',
      meta: { qmdUrl: qmd.baseUrl, collections: ['nexus-kb'], searchMode: 'lex' },
    }),
  );

  try {
    const healthRes = await fetch(`${bridge.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; provider: string; searchMode: string };
    assert.equal(health.ok, true);
    assert.equal(health.provider, 'qmd');
    assert.equal(health.searchMode, 'lex');

    // Missing auth must be rejected with 401.
    const unauthRes = await fetch(`${bridge.baseUrl}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'WAL', limit: 5 }),
    });
    assert.equal(unauthRes.status, 401);

    // Authorized /recall filters disallowed collections and caps scores.
    const recallRes = await fetch(`${bridge.baseUrl}/recall`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer bridge-secret',
      },
      body: JSON.stringify({
        botId: 'bot-1',
        projectPath: '/tmp/other-project',
        query: 'SQLite WAL',
        tiers: ['semantic'],
        limit: 5,
        nowMs: Date.now(),
      }),
    });
    assert.equal(recallRes.status, 200);
    const recalled = (await recallRes.json()) as {
      hits: Array<{ recordId: string; evidenceNote: string; score: number }>;
    };
    assert.equal(recalled.hits.length, 1);
    assert.equal(recalled.hits[0]?.evidenceNote, 'qmd://nexus-kb/runbooks/sqlite-wal.md');
    assert.match(recalled.hits[0]?.recordId ?? '', /^qmd:nexus-kb:runbooks\/sqlite-wal\.md#[0-9a-f]{8}$/);
    assert.ok((recalled.hits[0]?.score ?? 0) <= 0.88);
    assert.equal(qmdRequests[0]?.auth, 'Bearer upstream-qmd-secret');

    // Authorized /read returns sliced document content.
    const readRes = await fetch(`${bridge.baseUrl}/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer bridge-secret',
      },
      body: JSON.stringify({
        uri: 'qmd://nexus-kb/runbooks/sqlite-wal.md',
        fromLine: 1,
        maxLines: 10,
      }),
    });
    assert.equal(readRes.status, 200);
    const doc = (await readRes.json()) as { uri: string; content: string };
    assert.equal(doc.uri, 'qmd://nexus-kb/runbooks/sqlite-wal.md');
    assert.match(doc.content, /busy_timeout=5000/);

    // Missing document returns 404.
    const missingRes = await fetch(`${bridge.baseUrl}/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer bridge-secret',
      },
      body: JSON.stringify({ uri: 'qmd://nexus-kb/runbooks/missing.md' }),
    });
    assert.equal(missingRes.status, 404);

    // Path traversal returns 400 and non-allowlisted collection returns 403.
    const traversalRes = await fetch(`${bridge.baseUrl}/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer bridge-secret',
      },
      body: JSON.stringify({ uri: 'qmd://nexus-kb/../../etc/passwd' }),
    });
    assert.equal(traversalRes.status, 400);

    const forbiddenRes = await fetch(`${bridge.baseUrl}/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer bridge-secret',
      },
      body: JSON.stringify({ uri: 'qmd://forbidden-kb/secret.md' }),
    });
    assert.equal(forbiddenRes.status, 403);
  } finally {
    provider.close?.();
    await bridge.close();
    await qmd.close();
  }
});

test('readEnvQmdExternalMemoryConfig defaults to lex mode and 600ms timeout', () => {
  const prevUrl = process.env.CLOUDCLI_BOT_QMD_URL;
  const prevMode = process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE;
  const prevTimeout = process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS;
  try {
    process.env.CLOUDCLI_BOT_QMD_URL = 'http://127.0.0.1:8181';
    delete process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE;
    delete process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS;
    const cfg = readEnvQmdExternalMemoryConfig();
    assert.equal(cfg.baseUrl, 'http://127.0.0.1:8181');
    assert.equal(cfg.searchMode, 'lex');
    assert.equal(cfg.timeoutMs, 600);
  } finally {
    if (prevUrl === undefined) delete process.env.CLOUDCLI_BOT_QMD_URL;
    else process.env.CLOUDCLI_BOT_QMD_URL = prevUrl;
    if (prevMode === undefined) delete process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE;
    else process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE = prevMode;
    if (prevTimeout === undefined) delete process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS;
    else process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS = prevTimeout;
  }
});
