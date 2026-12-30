import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import * as fileSystem from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import spawnProcess from 'cross-spawn';
import express from 'express';

import { createGitRouter } from '@/modules/git/git.routes.js';

test('commit pages keep the next commit for the next page and reject invalid offsets', async (t) => {
  const cwd = await fileSystem.mkdtemp(join(tmpdir(), 'git-history-'));
  t.after(() => fileSystem.rm(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd });
  for (const message of ['older', 'latest']) {
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', message], { cwd });
  }
  const app = express();
  app.use(createGitRouter({
    fileSystem,
    spawnProcess,
    resolveProjectPathById: () => cwd,
    queryClaude: async (): Promise<never> => { throw new Error('unexpected provider call'); },
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/commits?project=p&limit=1`;
  for (const [suffix, message, hasMore] of [['', 'latest', true], ['&offset=1', 'older', false]] as const) {
    const page = await (await fetch(url + suffix)).json() as { commits: { message: string }[]; hasMore: boolean };
    assert.deepEqual(page.commits.map((commit) => commit.message), [message]);
    assert.equal(page.hasMore, hasMore);
  }
  assert.equal((await fetch(url + '&offset=-1')).status, 400);
});
