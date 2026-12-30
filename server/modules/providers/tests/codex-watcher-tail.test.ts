import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

const event = (message: string) => JSON.stringify({
  type: 'event_msg', payload: { type: 'task_complete', last_agent_message: message },
});

test('Codex file watcher preserves the last valid title across EOFs, wide rows, rewrites and engine renames', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-title-tail-'));
  const workspace = await createWorkspaceFixture();
  const previousHome = process.env.CODEX_HOME;
  const previousDb = process.env.DATABASE_PATH;
  process.env.CODEX_HOME = root;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  t.after(async () => {
    closeConnection();
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    if (previousDb === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDb;
    await rm(root, { force: true, recursive: true });
  });
  await initializeDatabase();
  const dir = path.join(root, 'sessions');
  await mkdir(dir);
  const index = path.join(root, 'session_index.jsonl');
  const file = path.join(dir, 'rollout.jsonl');
  const watcher = new CodexSessionSynchronizer();
  const meta = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: workspace } });
  const wide = JSON.stringify({ type: 'message', payload: { text: '雨'.repeat(30_000) } });
  const cases = [
    { id: 'small', rows: [event('旧'), 'null', '1', '[]', '[', event('  '), event('尾行没有换行')], sep: '\n', title: '尾行没有换行' },
    { id: 'cr', rows: [wide, event('回车分行'), event('   '), '{unfinished'], sep: '\r', title: '回车分行' },
    { id: 'long-tail', rows: [event('超长尾部之前'), wide], sep: '\r\n', title: '超长尾部之前' },
    { id: 'wide-event', rows: [JSON.stringify({ padding: 'z'.repeat(75_000), ...JSON.parse(event('跨窗口的合法记录')) })], sep: '\n', title: '跨窗口的合法记录' },
    { id: 'empty', rows: [wide, event(' '), 'null', '{unfinished'], sep: '\n', title: 'Untitled Codex Session' },
    { id: 'indexed', rows: [event('正文')], sep: '\n', title: '引擎重命名' },
  ];
  await writeFile(index, ['旧引擎名称', '引擎重命名'].map(thread_name => JSON.stringify({ id: 'indexed', thread_name })).join('\n'));
  for (const { id, rows, sep, title } of cases) {
    // Same path is rewritten between cases: a process-local, path-only title cache would leak the preceding thread.
    await writeFile(file, [meta(id), ...rows].join(sep));
    assert.equal(await watcher.synchronizeFile(file), id);
    assert.equal(sessionsDb.getSessionById(id)?.custom_name, title);
  }

  // Opt-in timing compares exactly the same public watcher call and SQLite postcondition on both revisions.
  if (process.env.CLOUDCLI_BENCH_CODEX_TITLE === '1') {
    const filler = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'a'.repeat(192) } });
    const rollout = [meta('perf'), ...Array(48_000).fill(filler), event('performance fixture title')].join('\n');
    await writeFile(file, rollout);
    const ms: number[] = [];
    for (let run = 0; run < 19; run++) {
      const start = performance.now();
      assert.equal(await watcher.synchronizeFile(file), 'perf');
      if (run >= 4) ms.push(performance.now() - start);
      assert.equal(sessionsDb.getSessionById('perf')?.custom_name, 'performance fixture title');
    }
    ms.sort((a, b) => a-b);
    t.diagnostic(JSON.stringify({ bytes: Buffer.byteLength(rollout), samples: ms.length, p50: ms[7], p95: ms[14] }));
  }
});
