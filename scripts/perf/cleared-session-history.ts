// Run: node_modules/.bin/tsx --tsconfig server/tsconfig.json scripts/perf/cleared-session-history.ts
// Compare in two isolated checkouts on identical hardware; the only network I/O is loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-history-bench-'));
Object.assign(process.env, { HOME: dir, DATABASE_PATH: path.join(dir, 'auth.db') });
const { closeConnection, initializeDatabase, sessionsDb, getConnection } = await import('../../server/modules/database/index.js');
const { default: providerRouter } = await import('../../server/modules/providers/provider.routes.js');
const server = express().use('/api/providers', providerRouter).listen(0, '127.0.0.1');
try {
  if (!server.listening) await once(server, 'listening');
  await initializeDatabase();
  const stamp = '2026-01-01T00:00:00.000Z';
  for (const [key, sizes, offsets] of [
    ['short', [30], [0]], ['cleared', [1200, 1200, 1200, 1200, 1200, 1200], [0, 1195, 6000]],
  ] as const) {
    const appId = key + '-bench-0';
    for (const [segment, size] of sizes.entries()) {
      const nativeId = key + '-bench-' + segment;
      const file = path.join(dir, nativeId + '.jsonl');
      const lines = Array.from({ length: size }, (_, i) => {
        const role = i % 2 ? 'assistant' : 'user';
        return JSON.stringify({ type: role, uuid: nativeId + '-' + i,
          parentUuid: i ? nativeId + '-' + (i - 1) : null, timestamp: stamp,
          sessionId: nativeId, cwd: '/fixture', message: { role, content: [{ type: 'text', text: 'fixture ' + i }] } });
      });
      await writeFile(file, lines.join('\n') + '\n');
      if (segment) sessionsDb.assignProviderSessionId(appId, nativeId);
      sessionsDb.createSession(nativeId, 'claude', '/fixture', 'Fixture', stamp, stamp, file);
      if (segment < sizes.length - 1) assert.ok(sessionsDb.clearProviderSessionContext(appId));
    }
    getConnection().prepare('UPDATE superseded_provider_sessions SET created_at = ? WHERE session_id = ?').run(stamp, appId);
    const total = sizes.reduce<number>((a, b) => a + b, 0) + sizes.length - 1;
    for (const offset of offsets) {
      const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/providers/sessions/' + appId + '/messages?limit=20&offset=' + offset;
      const samples: number[] = [];
      let digest: string | undefined;
      for (let i = -10; i < 80; i++) {
        const start = performance.now();
        const response = await fetch(url);
        const body = await response.text();
        if (i >= 0) samples.push(performance.now() - start);
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(body).data.total, total);
        const hash = createHash('sha256').update(body).digest('hex');
        digest ??= hash;
        assert.equal(hash, digest);
      }
      samples.sort((a,b) => a-b);
      console.log(JSON.stringify({key, offset, total, samples: samples.length, p50: samples[39], p95: samples[75], sha256: digest}));
    }
  }
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
  closeConnection();
  await rm(dir, { recursive: true, force: true });
}
