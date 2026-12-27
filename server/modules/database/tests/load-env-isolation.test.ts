import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

// eslint-disable-next-line boundaries/no-unknown
import { applyRuntimeEnvironmentDefaults } from '../../../load-env.js';

test('git install isolates CLOUDCLI_DATA_DIR, DATABASE_PATH, and all engine roots under .dev-runtime by default', () => {
  const env: NodeJS.ProcessEnv = {};
  const appRoot = '/tmp/repo-worktree';
  const homeDir = '/Users/tester';

  const result = applyRuntimeEnvironmentDefaults({
    appRoot,
    env,
    homeDir,
    isGitInstall: true,
  });

  const expectedDataDir = path.join(appRoot, '.dev-runtime');
  assert.equal(result.devIsolated, true);
  assert.equal(result.dataDir, expectedDataDir);
  assert.equal(env.CLOUDCLI_DATA_DIR, expectedDataDir);
  assert.equal(env.DATABASE_PATH, path.join(expectedDataDir, 'auth.db'));
  assert.equal(
    env.CLOUDCLI_ANTIGRAVITY_DATA_DIR,
    path.join(expectedDataDir, 'engines', 'antigravity', 'antigravity-cli'),
  );
  assert.equal(env.ZCODE_STORAGE_DIR, path.join(expectedDataDir, 'engines', 'zcode'));
  assert.equal(env.CODEX_HOME, path.join(expectedDataDir, 'engines', 'codex'));
  assert.equal(env.CLAUDE_CONFIG_DIR, path.join(expectedDataDir, 'engines', 'claude'));
  assert.equal(env.XDG_DATA_HOME, path.join(expectedDataDir, 'engines', 'xdg-data'));
  assert.equal(env.CLOUDCLI_CURSOR_DATA_DIR, path.join(expectedDataDir, 'engines', 'cursor'));
});

test('git install with explicit DATABASE_PATH collocates isolated data and preserves explicit engine overrides', () => {
  const env: NodeJS.ProcessEnv = {
    DATABASE_PATH: '/tmp/smoke-123/auth.db',
    CODEX_HOME: '/tmp/custom-codex',
  };

  const result = applyRuntimeEnvironmentDefaults({
    appRoot: '/tmp/repo-worktree',
    env,
    homeDir: '/Users/tester',
    isGitInstall: true,
  });

  assert.equal(result.devIsolated, true);
  assert.equal(result.dataDir, '/tmp/smoke-123');
  assert.equal(env.CLOUDCLI_DATA_DIR, '/tmp/smoke-123');
  assert.equal(env.DATABASE_PATH, '/tmp/smoke-123/auth.db');
  assert.equal(env.CODEX_HOME, '/tmp/custom-codex');
  assert.equal(
    env.CLOUDCLI_ANTIGRAVITY_DATA_DIR,
    path.join('/tmp/smoke-123', 'engines', 'antigravity', 'antigravity-cli'),
  );
});

test('CLOUDCLI_DEV_SHARED_HOME=1 opts a git checkout back into the shared ~/.cloudcli home', () => {
  const env: NodeJS.ProcessEnv = {
    CLOUDCLI_DEV_SHARED_HOME: '1',
  };

  const result = applyRuntimeEnvironmentDefaults({
    appRoot: '/tmp/repo-worktree',
    env,
    homeDir: '/Users/tester',
    isGitInstall: true,
  });

  assert.equal(result.devIsolated, false);
  assert.equal(env.CLOUDCLI_DATA_DIR, undefined);
  assert.equal(env.DATABASE_PATH, path.join('/Users/tester', '.cloudcli', 'auth.db'));
  assert.equal(env.CLOUDCLI_ANTIGRAVITY_DATA_DIR, undefined);
});

test('npm (production) install keeps ~/.cloudcli/auth.db and never overrides engine roots', () => {
  const env: NodeJS.ProcessEnv = {};

  const result = applyRuntimeEnvironmentDefaults({
    appRoot: '/Users/tester/.cloudcli/runtime/node_modules/@azrael/cloudcli',
    env,
    homeDir: '/Users/tester',
    isGitInstall: false,
  });

  assert.equal(result.devIsolated, false);
  assert.equal(env.CLOUDCLI_DATA_DIR, undefined);
  assert.equal(env.DATABASE_PATH, path.join('/Users/tester', '.cloudcli', 'auth.db'));
  assert.equal(env.CLOUDCLI_ANTIGRAVITY_DATA_DIR, undefined);
  assert.equal(env.ZCODE_STORAGE_DIR, undefined);
  assert.equal(env.CODEX_HOME, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});
