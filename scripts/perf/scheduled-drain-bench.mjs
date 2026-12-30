// Run from the measured checkout:
// node_modules/.bin/tsx --tsconfig server/tsconfig.json scripts/perf/scheduled-drain-bench.mjs
// Disposable auth.db and synthetic non-executing runtime only; no real provider or IM account.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const root = mkdtempSync(path.join(os.tmpdir(), 'scheduled-drain-bench-'));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root,
  WORKSPACES_ROOT: root, WORKSPACES_ROOTS: root,
  DATABASE_PATH: path.join(root, 'auth.db'),
});
const base = process.cwd() + '/server/modules';
const { initializeDatabase, getConnection, closeConnection, userDb, sessionsDb } = await import(base + '/database/index.ts');
const { dispatchDueScheduledMessages, closeScheduledMessageDispatcher } =
  await import(base + '/scheduled-messages/services/scheduled-message-dispatcher.service.ts');
const { chatRunRegistry } = await import(base + '/websocket/index.ts');

try {
  await initializeDatabase();
  const db = getConnection();
  const user = userDb.createUser('synthetic', 'hash');
  const names = Array.from({ length: 10 }, (_, i) => 's-' + i);
  for (const id of names) sessionsDb.createAppSession(id, 'claude', root, id);
  const rows = db.prepare(
    'INSERT INTO scheduled_messages(id,user_id,session_id,content,options,scheduled_for) VALUES(?,?,?,?,?,?)',
  );
  const now = new Date('2026-12-30T15:00:00Z');
  const expected = names.map((_, i) => 'first-' + i);
  const results = [];
  const sizes = (process.env.BENCH_SIZES ?? '200,2000,20000').split(',').map(Number);
  const countSamples = Number(process.env.BENCH_SAMPLES ?? 11);
  assert.ok(Number.isSafeInteger(countSamples) && countSamples >= 5);
  assert.ok(sizes.every(size => Number.isSafeInteger(size) && size >= names.length));
  const percentile = (samples, quantile) => samples[Math.ceil(samples.length * quantile) - 1];

  for (const size of sizes) {
    const times = [];
    let resultHash;
    for (let sample = -2; sample < countSamples; sample++) {
      db.exec('DELETE FROM scheduled_messages');
      db.transaction(() => {
        for (let i = 0; i < size; i++) {
          rows.run(
            'm-' + i, user.id, names[i % 10],
            (i < 10 ? expected[i] : 'backlog-' + i) + ' ' + 'x'.repeat(1800),
            JSON.stringify({ fixture: true }),
            new Date(now.getTime() - 2000 + i % 10).toISOString(),
          );
        }
      })();

      let release;
      const block = new Promise(resolve => { release = resolve; });
      const seen = [];
      let runtimeDone = 0;
      const runtime = {
        hasRuntime: () => true,
        hasBackgroundWork: () => false,
        abort: async () => true,
        run: async (_provider, command) => {
          seen.push(command.split(' ')[0]);
          await block;
          runtimeDone++;
        },
      };
      const started = performance.now();
      const count = await dispatchDueScheduledMessages(runtime, now);
      const elapsed = performance.now() - started;
      assert.equal(count, names.length);
      assert.deepEqual(seen.sort(), expected.slice().sort());
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scheduled_messages WHERE status='sent'").get().n, 10);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scheduled_messages WHERE status='pending'").get().n, size - 10);
      if (sample >= 0) times.push(elapsed);
      const pre = db.prepare('SELECT id,status FROM scheduled_messages ORDER BY id').all();

      // Prevent the synthetic test from dispatching the rest of the oversized
      // backlog when the ten blocked fake runs are released for fixture cleanup.
      db.exec("DELETE FROM scheduled_messages WHERE status='pending'");
      release();
      for (let tick = 0; tick < 80; tick++) {
        await new Promise(resolve => setImmediate(resolve));
        if (runtimeDone === 10 && names.every(id => !chatRunRegistry.isProcessing(id))) break;
      }
      for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(runtimeDone, 10);
      const post = db.prepare('SELECT id,status,failure_reason FROM scheduled_messages ORDER BY id').all();
      const hash = createHash('sha256').update(JSON.stringify({ pre, post })).digest('hex');
      if (resultHash) assert.equal(hash, resultHash);
      else resultHash = hash;
      closeScheduledMessageDispatcher();
      chatRunRegistry.clearAll();
    }
    times.sort((a, b) => a - b);
    results.push({ size, samples: times, p50: percentile(times, 0.5), p95: percentile(times, 0.95), resultHash });
  }
  console.log('RESULT ' + JSON.stringify(results));
} finally {
  closeConnection();
  rmSync(root, { recursive: true, force: true });
}
