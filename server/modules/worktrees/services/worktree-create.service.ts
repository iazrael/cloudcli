import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type {
  CreateWorktreeInput,
  CreateWorktreeResult,
  GitCommandRunner,
  WorktreeFileSystem,
} from '@/shared/types.js';
import { AppError, normalizeProjectPath } from '@/shared/utils.js';
import {
  listWorktreePorcelainEntries,
  validateWorktreeBranchName,
} from '@/modules/worktrees/services/worktree-git.service.js';

/**
 * Turns a branch name into a filesystem-safe folder name:
 * "feature/login-form" → "feature-login-form".
 */
function sanitizeBranchForDirectoryName(branch: string): string {
  const sanitized = branch
    .replace(/[/\\:*?"<>|\s]+/g, '-')
    .replace(/\.+$/g, '')
    .replace(/^-+|-+$/g, '');

  if (!sanitized) {
    throw new AppError('Branch name cannot be converted to a folder name', {
      code: 'INVALID_WORKTREE_FOLDER_NAME',
      statusCode: 400,
    });
  }

  return sanitized;
}

/**
 * Creates a linked worktree under the main checkout's local .worktrees directory.
 */
export async function createWorktree(
  input: CreateWorktreeInput,
  dependencies: {
    runGit: GitCommandRunner;
    fileSystem: WorktreeFileSystem;
  },
): Promise<CreateWorktreeResult> {
  const { fileSystem, runGit } = dependencies;
  const branch = validateWorktreeBranchName(input.branch);

  const entries = await listWorktreePorcelainEntries(input.projectPath, runGit);
  const repositoryRoot = entries[0].path;

  const checkedOutElsewhere = entries.find((entry) => entry.branch === branch);
  if (checkedOutElsewhere) {
    throw new AppError(`Branch "${branch}" is already checked out in another worktree`, {
      code: 'BRANCH_ALREADY_CHECKED_OUT',
      statusCode: 409,
      details: checkedOutElsewhere.path,
    });
  }

  const worktreesContainer = path.join(repositoryRoot, '.worktrees');
  if (lstatSync(worktreesContainer, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new AppError('Worktree container cannot be a symlink', { code: 'INVALID_WORKTREE_PATH', statusCode: 403 });
  }
  try {
    await runGit(['check-ignore', '-q', '.worktrees/'], repositoryRoot);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'GIT_COMMAND_FAILED' || error.details) throw error;
    const { stdout } = await runGit(['rev-parse', '--git-path', 'info/exclude'], repositoryRoot);
    const exclude = path.resolve(repositoryRoot, stdout.trim());
    mkdirSync(path.dirname(exclude), { recursive: true });
    const previous = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!previous.split(/\r?\n/).includes('/.worktrees/')) {
      appendFileSync(exclude, (previous && !previous.endsWith('\n') ? '\n' : '') + '/.worktrees/\n');
    }
    await runGit(['check-ignore', '-q', '.worktrees/'], repositoryRoot);
  }
  const worktreePath = normalizeProjectPath(
    path.join(worktreesContainer, sanitizeBranchForDirectoryName(branch)),
  );

  if (await fileSystem.pathExists(worktreePath)) {
    throw new AppError(`Folder already exists: ${worktreePath}`, {
      code: 'WORKTREE_FOLDER_EXISTS',
      statusCode: 409,
    });
  }

  const { stdout: branchListOutput } = await runGit(
    ['branch', '--list', branch, '--format=%(refname:short)'],
    repositoryRoot,
  );
  const branchExists = branchListOutput
    .split('\n')
    .some((line) => line.trim() === branch);

  if (branchExists) {
    await runGit(['worktree', 'add', worktreePath, branch], repositoryRoot);
  } else {
    const baseBranch = input.baseBranch?.trim() || entries[0].branch;
    if (!baseBranch) {
      throw new AppError('Cannot determine a base branch (main worktree is detached)', {
        code: 'WORKTREE_BASE_BRANCH_UNKNOWN',
        statusCode: 400,
      });
    }

    await runGit(
      ['worktree', 'add', worktreePath, '-b', branch, validateWorktreeBranchName(baseBranch)],
      repositoryRoot,
    );
  }

  return { worktreePath, branch, createdBranch: !branchExists };
}
