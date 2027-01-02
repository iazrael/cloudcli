import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import spawn from 'cross-spawn';
import express from 'express';

import { createGitRouter } from '@/modules/git/git.routes.js';

const execFileAsync = promisify(execFile);

async function withGitApi(
  run: (context: {
    projectPath: string;
    git(...args: string[]): Promise<string>;
    changes(): Promise<string[]>;
    write(file: string, content: string): Promise<void>;
    read(file: string): Promise<string>;
    get(endpoint: string): Promise<{ status: number; body: Record<string, unknown> }>;
    post(endpoint: string, payload: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>;
  }) => Promise<void>,
): Promise<void> {
  const projectPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-sync-routes-')));
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const app = express();
  app.use(express.json());
  app.use('/api/git', createGitRouter({
    fileSystem: fs,
    spawnProcess: spawn,
    resolveProjectPathById: () => projectPath,
    queryClaude: unexpectedProvider,
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/api/git`;
  const git = async (...args: string[]) => (await execFileAsync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: projectPath })).stdout;
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(projectPath, file)), { recursive: true });
    await fs.writeFile(path.join(projectPath, file), content);
  };

  try {
    await git('init', '--quiet', '--initial-branch=main');
    await run({
      projectPath,
      git,
      write,
      read: (file) => fs.readFile(path.join(projectPath, file), 'utf8'),
      changes: async () => (await git('status', '--porcelain', '--untracked-files=all')).split('\n').filter(Boolean),
      get: async (endpoint) => {
        const res = await fetch(`${baseUrl}${endpoint}`);
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      },
      post: async (endpoint, payload) => {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project: 'project-1', ...payload }),
        });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(projectPath, { recursive: true, force: true });
  }
}

test('status expands untracked folders, diffs symlinks literally, and keeps literal brackets', async () => {
  await withGitApi(async ({ write, git, get, post, projectPath }) => {
    await write('scripts/nested/two file.mjs', 'two\n');
    await write('app/[id].tsx', 'before\n');
    await write('app/i.tsx', 'before\n');
    await git('add', 'app');
    await git('commit', '--quiet', '-m', 'init');
    await write('app/[id].tsx', 'selected\n');
    await write('app/i.tsx', 'neighbour\n');
    await fs.symlink('missing-target', path.join(projectPath, 'scripts/dangling'));

    const status = await get('/status?project=project-1');
    assert.equal(status.status, 200);
    assert.deepEqual([...(status.body.untracked as string[])].sort(), ['scripts/dangling', 'scripts/nested/two file.mjs']);

    const diffBracket = await get(`/diff?project=project-1&file=${encodeURIComponent('app/[id].tsx')}`);
    assert.match(String(diffBracket.body.diff), /^\+selected$/m);
    assert.doesNotMatch(String(diffBracket.body.diff), /neighbour/);

    const diffLink = await get(`/diff?project=project-1&file=${encodeURIComponent('scripts/dangling')}`);
    assert.match(String(diffLink.body.diff), /\+missing-target$/);

    assert.equal((await post('/stage', { files: ['app/[id].tsx'] })).status, 200);
    assert.equal(await git('diff', '--cached', '--name-only'), 'app/[id].tsx\n');
  });
});

test('discard reverts staged edits/deletions, unstages new files, and refuses conflicts or non-exact paths', async () => {
  await withGitApi(async ({ write, read, git, post, changes }) => {
    await write('src/a.txt', 'committed\n');
    await write('src/b.txt', 'committed\n');
    await git('add', '.');
    await git('commit', '--quiet', '-m', 'init');

    await write('src/a.txt', 'staged\n');
    await git('add', 'src/a.txt');
    await write('src/a.txt', 'unstaged\n');
    await write('src/new.txt', 'only copy\n');
    await git('add', 'src/new.txt');

    assert.equal((await post('/discard', { file: 'src/a.txt' })).status, 200);
    assert.equal(await read('src/a.txt'), 'committed\n');

    assert.equal((await post('/discard', { file: 'src/new.txt' })).status, 200);
    assert.equal(await read('src/new.txt'), 'only copy\n');
    assert.deepEqual(await changes(), ['?? src/new.txt']);

    for (const badPath of ['src', '.', '..', '../outside.txt', ['src/new.txt']]) {
      assert.equal((await post('/delete-untracked', { file: badPath })).status, 400);
      assert.equal((await post('/discard', { file: badPath })).status, 400);
    }

    assert.equal((await post('/delete-untracked', { file: 'src/a.txt' })).status, 400);
    assert.equal((await post('/delete-untracked', { file: 'src/new.txt' })).status, 200);
    assert.deepEqual(await changes(), []);
  });
});

test('discard unstages newly added files in a freshly initialized repository with unborn HEAD', async () => {
  await withGitApi(async ({ write, read, git, post, changes }) => {
    await write('src/first.txt', 'hello unborn head\n');
    await git('add', 'src/first.txt');
    await write('src/first.txt', 'hello unborn head modified\n');

    const res = await post('/discard', { file: 'src/first.txt' });
    assert.equal(res.status, 200);
    assert.equal(await read('src/first.txt'), 'hello unborn head modified\n');
    assert.deepEqual(await changes(), ['?? src/first.txt']);
  });
});
