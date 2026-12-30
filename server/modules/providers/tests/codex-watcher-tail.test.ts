import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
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

  const rename = (id: string, thread_name: unknown) => JSON.stringify({ id, thread_name });
  const padding = JSON.stringify({ unused: '填'.repeat(30_000) });
  for (const [id, records, expected] of [
    ['ancient', [rename('ancient', '回退的旧索引'), padding], '回退的旧索引'],
    ['nearby', [rename('nearby', '旧'), padding, '\uFEFF' + rename('nearby', '新'), rename('nearby', 12), '{'], '新'],
    ['cleared', [rename('cleared', '改名前'), padding, rename('cleared', '')], '正文标题'],
    ['missing', [padding, rename('some-other-thread', '不应串会话')], '正文标题'],
  ] as const) {
    await writeFile(file, [meta(id), event('正文标题')].join('\n'));
    await writeFile(index, records.join('\r'));
    assert.equal(await watcher.synchronizeFile(file), id);
    assert.equal(sessionsDb.getSessionById(id)?.custom_name, expected);
  }
  await writeFile(index, '');
  // Place the 64 KiB window boundary inside a four-byte UTF-8 character.
  // Its enclosing JSON record must be reread from its true beginning.
  const crossId = 'cross-window';
  const crossTitle = '跨窗🌿命中';
  const crossEvent = event(crossTitle);
  const splitByte = Buffer.from(crossEvent).indexOf(Buffer.from('🌿')) + 1;
  const suffixBudget = 65_536 - (Buffer.byteLength(crossEvent) - splitByte) - 1;
  const suffix = JSON.stringify('x'.repeat(suffixBudget - 2));
  await writeFile(file, [meta(crossId), wide, crossEvent, suffix].join('\n'));
  assert.equal(await watcher.synchronizeFile(file), crossId);
  assert.equal(sessionsDb.getSessionById(crossId)?.custom_name, crossTitle);
  await writeFile(file, '');
  assert.equal(await watcher.synchronizeFile(file), null);
  await rm(file);
  assert.equal(await watcher.synchronizeFile(file), null);

  // An atomic writer may replace equally sized data under the same path and
  // deliberately restore mtime; no previous thread's title may survive.
  const fixedTime = new Date('2020-01-02T00:00:00Z');
  let previousSize = 0;
  for (const [id, title] of [['equal-A', '红红'], ['equal-B', '绿绿']]) {
    await writeFile(file, [meta(id), wide, event(title)].join('\n'));
    await utimes(file, fixedTime, fixedTime);
    const { size } = await stat(file);
    if (previousSize) assert.equal(size, previousSize);
    previousSize = size;
    assert.equal(await watcher.synchronizeFile(file), id);
    assert.equal(sessionsDb.getSessionById(id)?.custom_name, title);
  }

  // Simulate a torn append in the middle of a UTF-8 code point: it is not a
  // completed turn. Reopen the same database and resume with the remaining
  // bytes and no terminal newline, as happens after an application restart.
  const id = 'restart';
  const title = '新🌿标题';
  const final = Buffer.from(event(title));
  const split = final.indexOf(Buffer.from('🌿')) + 2;
  await writeFile(file, Buffer.concat([Buffer.from([meta(id), wide, ''].join('\n')), final.subarray(0, split)]));
  assert.equal(await watcher.synchronizeFile(file), id);
  assert.equal(sessionsDb.getSessionById(id)?.custom_name, 'Untitled Codex Session');
  closeConnection();
  await initializeDatabase();
  await appendFile(file, final.subarray(split));
  assert.equal(await new CodexSessionSynchronizer().synchronizeFile(file), id);
  assert.equal(sessionsDb.getSessionById(id)?.custom_name, title);

  // Opt-in timing compares exactly the same public watcher call and SQLite postcondition on both revisions.
  if (process.env.CLOUDCLI_BENCH_CODEX_TITLE === '1') {
    const filler = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'a'.repeat(192) } });
    for (const [scenario, count, completionLast] of [
      ['recent', 48_000, true], ['distant', 48_000, false], ['small', 64, true],
      ['index-recent', 64, true], ['index-distant', 64, true],
    ] as const) {
      const id = `perf-${scenario}`;
      const title = 'performance fixture title';
      const rows = Array<string>(count).fill(filler);
      if (completionLast) rows.push(event(title)); else rows.unshift(event(title));
      const rollout = [meta(id), ...rows].join('\n');
      await writeFile(file, rollout);
      const indexRows = scenario.startsWith('index-')
        ? Array.from({ length: 48_000 }, (_, i) => rename('other-' + i, 'other title'))
        : [];
      if (scenario === 'index-recent') indexRows.push(rename(id, title));
      if (scenario === 'index-distant') indexRows.unshift(rename(id, title));
      const indexText = indexRows.join('\n');
      await writeFile(index, indexText);
      const ms: number[] = [];
      for (let run = 0; run < 19; run++) {
        const start = performance.now();
        assert.equal(await watcher.synchronizeFile(file), id);
        if (run >= 4) ms.push(performance.now() - start);
        assert.equal(sessionsDb.getSessionById(id)?.custom_name, title);
      }
      ms.sort((a, b) => a-b);
      t.diagnostic(JSON.stringify({ scenario, indexBytes: Buffer.byteLength(indexText), bytes: Buffer.byteLength(rollout), samples: ms.length, p50: ms[7], p95: ms[14] }));
    }
  }
});
