import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  STAMP_FILENAME,
  computeLockSha256,
  isNodeModulesFresh,
  syncWorktreeDeps,
  writeStamp,
} from './sync-worktree-deps.mjs';

function makeLock(packages) {
  return JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture' },
      ...packages,
    },
  }, null, 2);
}

function makeHiddenLock(packages) {
  return JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    packages,
  }, null, 2);
}

function setupRepo(dir, rootPkgs, nmPkgs) {
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package-lock.json'), makeLock(rootPkgs));
  if (nmPkgs !== null) {
    fs.writeFileSync(path.join(dir, 'node_modules', '.package-lock.json'), makeHiddenLock(nmPkgs));
  }
  return computeLockSha256(path.join(dir, 'package-lock.json'));
}

test('isNodeModulesFresh validates stamp, ABI mismatch, and bootstrap structural check', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-deps-fresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const reqPkg = { version: '1.0.0', resolved: 'https://r/a.tgz', integrity: 'sha512-aaa' };
  const optPkg = { version: '2.0.0', resolved: 'https://r/b.tgz', integrity: 'sha512-bbb', optional: true };

  // Bootstrap without stamp: required package present, optional package omitted -> fresh + writes stamp.
  const sha = setupRepo(dir, { 'node_modules/a': reqPkg, 'node_modules/b-linux': optPkg }, { 'node_modules/a': reqPkg });
  assert.equal(isNodeModulesFresh(dir, sha), true);
  assert.ok(fs.existsSync(path.join(dir, 'node_modules', STAMP_FILENAME)));

  // Different lockfile hash invalidates stamp.
  assert.equal(isNodeModulesFresh(dir, 'deadbeef'), false);

  // Different Node ABI invalidates stamp.
  assert.equal(isNodeModulesFresh(dir, sha, { nodeModulesAbi: '999' }), false);

  // Bootstrap fails when a required package is missing.
  fs.rmSync(path.join(dir, 'node_modules', STAMP_FILENAME));
  const sha2 = setupRepo(dir, { 'node_modules/a': reqPkg }, {});
  assert.equal(isNodeModulesFresh(dir, sha2), false);

  // Bootstrap fails when integrity differs.
  const sha3 = setupRepo(
    dir,
    { 'node_modules/a': reqPkg },
    { 'node_modules/a': { ...reqPkg, integrity: 'sha512-tampered' } },
  );
  assert.equal(isNodeModulesFresh(dir, sha3), false);
});

test('post-merge skips npm ci when lockfile is unchanged and runs npm ci when changed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-deps-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const reqPkg = { version: '1.0.0', resolved: 'https://r/a.tgz', integrity: 'sha512-aaa' };
  const sha = setupRepo(dir, { 'node_modules/a': reqPkg }, { 'node_modules/a': reqPkg });
  writeStamp(path.join(dir, 'node_modules'), sha);

  let ciCalls = 0;
  const skipped = syncWorktreeDeps({
    mode: 'post-merge',
    cwd: dir,
    runNpmCi: () => { ciCalls += 1; },
    log: () => {},
  });
  assert.equal(skipped.strategy, 'skip');
  assert.equal(ciCalls, 0);

  // Mutate package-lock.json -> must run npm ci and refresh stamp.
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    makeLock({ 'node_modules/a': { ...reqPkg, version: '1.0.1' } }),
  );
  const ran = syncWorktreeDeps({
    mode: 'post-merge',
    cwd: dir,
    runNpmCi: () => { ciCalls += 1; },
    log: () => {},
  });
  assert.equal(ran.strategy, 'npm-ci');
  assert.equal(ciCalls, 1);
  assert.equal(isNodeModulesFresh(dir, computeLockSha256(path.join(dir, 'package-lock.json'))), true);
});

test('post-create clones via APFS when lockfiles match and falls back on mismatch or clone error', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-deps-create-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const mainDir = path.join(base, 'main');
  const wtDir = path.join(base, 'wt');
  fs.mkdirSync(mainDir);
  fs.mkdirSync(wtDir);

  const reqPkg = { version: '1.0.0', resolved: 'https://r/a.tgz', integrity: 'sha512-aaa' };
  const mainSha = setupRepo(mainDir, { 'node_modules/a': reqPkg }, { 'node_modules/a': reqPkg });
  fs.writeFileSync(path.join(mainDir, 'node_modules', 'marker.txt'), 'main-original');
  writeStamp(path.join(mainDir, 'node_modules'), mainSha);
  fs.writeFileSync(path.join(wtDir, 'package-lock.json'), makeLock({ 'node_modules/a': reqPkg }));

  let ciCalls = 0;
  let postCloneCalled = 0;
  const res = syncWorktreeDeps({
    mode: 'post-create',
    cwd: wtDir,
    platform: 'darwin',
    resolveMain: () => mainDir,
    runNpmCi: () => { ciCalls += 1; },
    postCloneSetup: () => { postCloneCalled += 1; },
    log: () => {},
  });

  if (process.platform === 'darwin') {
    assert.equal(res.strategy, 'apfs-clone');
    assert.equal(ciCalls, 0);
    assert.equal(postCloneCalled, 1);
    // Cloned node_modules must be isolated from mainRepo.
    fs.writeFileSync(path.join(wtDir, 'node_modules', 'marker.txt'), 'wt-edited');
    assert.equal(fs.readFileSync(path.join(mainDir, 'node_modules', 'marker.txt'), 'utf8'), 'main-original');
  }

  // Fallback when worktree lockfile differs from main.
  fs.writeFileSync(path.join(wtDir, 'package-lock.json'), makeLock({ 'node_modules/a': { ...reqPkg, version: '2.0.0' } }));
  const mismatch = syncWorktreeDeps({
    mode: 'post-create',
    cwd: wtDir,
    platform: 'darwin',
    resolveMain: () => mainDir,
    runNpmCi: () => { ciCalls += 1; },
    postCloneSetup: () => {},
    log: () => {},
  });
  assert.equal(mismatch.strategy, 'npm-ci');
  assert.equal(ciCalls, 1);

  // Fallback when cp -Rc fails: cleans partial node_modules and runs npm ci.
  fs.writeFileSync(path.join(wtDir, 'package-lock.json'), makeLock({ 'node_modules/a': reqPkg }));
  let sawPartialRemoved = false;
  const cloneFail = syncWorktreeDeps({
    mode: 'post-create',
    cwd: wtDir,
    platform: 'darwin',
    resolveMain: () => mainDir,
    cloneNodeModules: (_src, dest) => {
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'partial'), 'x');
      return false;
    },
    runNpmCi: () => {
      sawPartialRemoved = !fs.existsSync(path.join(wtDir, 'node_modules'));
      ciCalls += 1;
    },
    postCloneSetup: () => {},
    log: () => {},
  });
  assert.equal(cloneFail.strategy, 'npm-ci');
  assert.equal(sawPartialRemoved, true);
  assert.equal(ciCalls, 2);
});
