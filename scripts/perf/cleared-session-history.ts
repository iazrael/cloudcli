// Run: node_modules/.bin/tsx --tsconfig server/tsconfig.json scripts/perf/cleared-session-history.ts
// Compare in two isolated checkouts on identical hardware; the only network I/O is loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-history-bench-'));
Object.assign(process.env, {
  HOME: dir,
  CLOUDCLI_DATA_DIR: path.join(dir, 'data'),
  CLOUDCLI_ANTIGRAVITY_DATA_DIR: dir,
  DATABASE_PATH: path.join(dir, 'auth.db'),
  XDG_DATA_HOME: path.join(dir, 'xdg-data'),
  XDG_CONFIG_HOME: path.join(dir, 'xdg-config'),
  XDG_CACHE_HOME: path.join(dir, 'xdg-cache'),
});
let server: ReturnType<express.Express['listen']> | undefined;
let closeConnection: (() => void) | undefined;
try {
  const db = await import('../../server/modules/database/index.js');
  closeConnection = db.closeConnection;
  const { initializeDatabase, sessionsDb, getConnection } = db;
  const { default: providerRouter } = await import('../../server/modules/providers/provider.routes.js');
  server = express().use('/api/providers', providerRouter).listen(0, '127.0.0.1');
  async function measure(key: string, appId: string, total: number, offset: number, count = 80, warmup = 10) {
    const url = 'http://127.0.0.1:' + (server!.address() as AddressInfo).port + '/api/providers/sessions/' + appId + '/messages?limit=20&offset=' + offset;
    const samples: number[] = [];
    let digest: string | undefined;
    for (let i = -warmup; i < count; i++) {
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
    console.log(JSON.stringify({key, offset, total, samples: samples.length, p50: samples[Math.ceil(samples.length * .5) - 1], p95: samples[Math.ceil(samples.length * .95) - 1], sha256: digest}));
  }
  if (!server.listening) await once(server, 'listening');
  await initializeDatabase();
  const stamp = '2026-01-01T00:00:00.000Z';
  if (process.argv.includes('--antigravity')) {
    for (const count of [20, 2500, 5000]) {
      const id = 'agy-' + count;
      const folder = path.join(dir, 'brain', id, '.system_generated', 'logs');
      await mkdir(folder, { recursive: true });
      const lines = [];
      for (let i = 0; i < count; i++) {
        const common = { source: 'MODEL', status: 'DONE', created_at: stamp };
        lines.push(JSON.stringify({ ...common, step_index: i * 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'view_file', args: { file: 'fixture' + i } }] }));
        lines.push(JSON.stringify({ ...common, step_index: i * 2 + 1, type: 'VIEW_FILE', content: 'result ' + i }));
      }
      await writeFile(path.join(folder, 'transcript.jsonl'), lines.join('\n') + '\n');
      sessionsDb.createSession(id, 'antigravity', '/fixture', 'Fixture', stamp, stamp);
      await measure('antigravity', id, count, 0, 15, 3);
    }
  } else for (const [key, sizes, offsets] of [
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
      await measure(key, appId, total, offset);
    }
  }
} finally {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  closeConnection?.();
  await rm(dir, { recursive: true, force: true });
}
