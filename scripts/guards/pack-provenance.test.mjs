// A correctly labelled fresh client build must not vouch for a stale server.
// Use a tiny disposable git fixture: no external package, port or provider.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('evidence refuses a client-only build when the backend cannot rebuild', async () => {
  const repo = await mkdtemp(path.join(tmpdir(), 'cloudcli-stale-backend-'));
  const clean = { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: clean, encoding: 'utf8' }).trim();
  try {
    git('init', '--quiet');
    await writeFile(path.join(repo, '.gitignore'), 'dist/\ndist-server/\n');
    const pkg = { name: '@azrael/cloudcli', version: '0.0.0',
      scripts: { build: 'node -e "throw Error(\'G0_STALE_BACKEND_REBUILD_REFUSED\')"' } };
    await writeFile(path.join(repo, 'package.json'), JSON.stringify(pkg));
    await writeFile(path.join(repo, 'package-lock.json'), '{}');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=guard@example.invalid', 'commit', '--quiet', '-m', 'fixture');
    await mkdir(path.join(repo, 'dist'));
    await mkdir(path.join(repo, 'dist-server'));
    await writeFile(path.join(repo, 'dist-server', 'stale.js'), '/* previous revision */');
    await writeFile(path.join(repo, 'dist', 'build-info.json'), JSON.stringify({ commit: git('rev-parse', 'HEAD'), dirty: false }));
    const report = path.join(repo, 'should-not-exist.json');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./pack-smoke.mjs', import.meta.url)),
      '--repo', repo, '--report', report], { env: clean, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /G0_STALE_BACKEND_REBUILD_REFUSED/);
    await assert.rejects(access(report), { code: 'ENOENT' });
  } finally { await rm(repo, { recursive: true, force: true }); }
});
