import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createWorktree } from '@/modules/worktrees/services/worktree-create.service.js';
import { runGitCommand } from '@/modules/worktrees/services/worktree-git.service.js';
import type { GitCommandResult } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const PORCELAIN = [
  'worktree /home/user/repo',
  'HEAD 1111111111111111111111111111111111111111',
  'branch refs/heads/main',
  '',
  'worktree /home/user/repo-worktrees/existing',
  'HEAD 2222222222222222222222222222222222222222',
  'branch refs/heads/existing-branch',
  '',
].join('\n');

type RecordedCall = { args: string[]; cwd: string };

/**
 * Fake GitCommandRunner: records every call and answers `worktree list` /
 * `branch --list` from canned data; everything else succeeds with no output.
 */
function createFakeRunner(existingBranches: string[]) {
  const calls: RecordedCall[] = [];
  const runner = async (args: string[], cwd: string): Promise<GitCommandResult> => {
    calls.push({ args, cwd });

    if (args[0] === 'worktree' && args[1] === 'list') {
      return { stdout: PORCELAIN, stderr: '' };
    }

    if (args[0] === 'branch' && args[1] === '--list') {
      const requested = args[2];
      const matches = existingBranches.filter((branch) => branch === requested);
      return { stdout: matches.join('\n'), stderr: '' };
    }

    return { stdout: '', stderr: '' };
  };

  return { calls, runner };
}

function createDependencies(runner: ReturnType<typeof createFakeRunner>['runner'], pathExists = false) {
  return {
    runGit: runner,
    fileSystem: {
      pathExists: async () => pathExists,
    },
  };
}

test('createWorktree creates a new branch from the main branch by default', async () => {
  const { calls, runner } = createFakeRunner([]);

  const result = await createWorktree(
    { projectPath: '/home/user/repo', branch: 'feature/login' },
    createDependencies(runner),
  );

  assert.equal(result.branch, 'feature/login');
  assert.equal(result.createdBranch, true);
  // Slashes in the branch become dashes in the folder name.
  assert.ok(result.worktreePath.endsWith('feature-login'));
  assert.ok(result.worktreePath.includes('repo/.worktrees'));

  const addCall = calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'add');
  assert.ok(addCall, 'expected a worktree add call');
  assert.deepEqual(addCall.args.slice(3), ['-b', 'feature/login', 'main']);
});

test('createWorktree checks out an existing branch without -b', async () => {
  const { calls, runner } = createFakeRunner(['bugfix']);

  const result = await createWorktree(
    { projectPath: '/home/user/repo', branch: 'bugfix' },
    createDependencies(runner),
  );

  assert.equal(result.createdBranch, false);

  const addCall = calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'add');
  assert.ok(addCall, 'expected a worktree add call');
  assert.ok(!addCall.args.includes('-b'));
  assert.equal(addCall.args.at(-1), 'bugfix');
});

test('createWorktree honors an explicit base branch', async () => {
  const { calls, runner } = createFakeRunner([]);

  await createWorktree(
    { projectPath: '/home/user/repo', branch: 'hotfix', baseBranch: 'release/1.0' },
    createDependencies(runner),
  );

  const addCall = calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'add');
  assert.ok(addCall);
  assert.equal(addCall.args.at(-1), 'release/1.0');
});

test('createWorktree rejects a branch already checked out in another worktree', async () => {
  const { runner } = createFakeRunner(['existing-branch']);

  await assert.rejects(
    createWorktree(
      { projectPath: '/home/user/repo', branch: 'existing-branch' },
      createDependencies(runner),
    ),
    (error: unknown) =>
      error instanceof AppError && error.code === 'BRANCH_ALREADY_CHECKED_OUT' && error.statusCode === 409,
  );
});

test('createWorktree rejects invalid branch names before touching git state', async () => {
  const { calls, runner } = createFakeRunner([]);

  await assert.rejects(
    createWorktree(
      { projectPath: '/home/user/repo', branch: '-rf' },
      createDependencies(runner),
    ),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_BRANCH_NAME',
  );

  assert.equal(calls.length, 0);
});

test('createWorktree rejects an occupied destination without running a mutating git command', async () => {
  const { calls, runner } = createFakeRunner([]);

  await assert.rejects(
    createWorktree(
      { projectPath: '/home/user/repo', branch: 'feature/login' },
      createDependencies(runner, true),
    ),
    (error: unknown) => error instanceof AppError && error.code === 'WORKTREE_FOLDER_EXISTS',
  );

  assert.equal(calls.some((call) => call.args[0] === 'worktree' && call.args[1] === 'add'), false);
});

// ---------------- acceptance #1 (execution): /.worktrees/ local-exclude handling ----------------

/** Creates a real git repository under a temp dir and returns its path plus a git helper. */
function createRealRepo(prefix: string, gitignoreContent: string): { repoDir: string; git: (args: string[]) => string } {
  const repoDir = mkdtempSync(path.join(tmpdir(), prefix));
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repoDir, '.gitignore'), gitignoreContent, 'utf8');
  writeFileSync(path.join(repoDir, 'README.md'), 'initial\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return { repoDir, git };
}

const realFsDependencies = {
  runGit: runGitCommand,
  fileSystem: { pathExists: async (candidatePath: string) => existsSync(candidatePath) },
};

test('acceptance #1: unignored repo gets exactly one idempotent /.worktrees/ line in git info/exclude, .gitignore untouched', async () => {
  const { repoDir, git } = createRealRepo('worktree-create-exclude-', 'node_modules\n');
  try {
    const first = await createWorktree({ projectPath: repoDir, branch: 'feat/a' }, realFsDependencies);
    // The worktree lands under the repository root's .worktrees directory.
    assert.equal(path.dirname(first.worktreePath), path.join(realpathSync(repoDir), '.worktrees'));

    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    assert.ok(existsSync(excludePath), 'git info/exclude must be created');
    const afterFirst = readFileSync(excludePath, 'utf8');
    assert.equal(
      afterFirst.split(/\r?\n/).filter((line) => line === '/.worktrees/').length,
      1,
      'exactly one /.worktrees/ line after the first worktree',
    );

    // A second worktree must not append the line again.
    await createWorktree({ projectPath: repoDir, branch: 'feat/b' }, realFsDependencies);
    const afterSecond = readFileSync(excludePath, 'utf8');
    assert.equal(
      afterSecond.split(/\r?\n/).filter((line) => line === '/.worktrees/').length,
      1,
      'the /.worktrees/ line stays unique after the second worktree',
    );

    // The controlled .gitignore is never modified.
    assert.equal(readFileSync(path.join(repoDir, '.gitignore'), 'utf8'), 'node_modules\n');
    // The main repository stays clean.
    assert.equal(git(['status', '--porcelain']), '');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('acceptance #1: a repo whose .gitignore already ignores .worktrees leaves info/exclude untouched', async () => {
  const { repoDir } = createRealRepo('worktree-create-gi-', 'node_modules\n/.worktrees/\n');
  try {
    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    const before = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : null;

    await createWorktree({ projectPath: repoDir, branch: 'feat/a' }, realFsDependencies);

    const after = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : null;
    assert.equal(after, before, 'info/exclude must not be written when .gitignore already ignores .worktrees/');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('acceptance #1: a pre-existing info/exclude ignore rule is kept byte-identical', async () => {
  const { repoDir } = createRealRepo('worktree-create-pre-', 'node_modules\n');
  try {
    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    mkdirSync(path.dirname(excludePath), { recursive: true });
    const seeded = 'my-local-only-file\n/.worktrees/\n';
    writeFileSync(excludePath, seeded, 'utf8');

    await createWorktree({ projectPath: repoDir, branch: 'feat/a' }, realFsDependencies);

    assert.equal(readFileSync(excludePath, 'utf8'), seeded, 'an existing exclude rule must not be rewritten');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
