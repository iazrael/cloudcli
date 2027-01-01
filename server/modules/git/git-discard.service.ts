import path from 'node:path';

import type { GitProcessRunner } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type SelectedFileInput = {
  repositoryRootPath: string;
  /** The path as `git status` lists it: relative to the repository root. */
  file: string;
  runCommand: GitProcessRunner;
  fileSystem: Pick<typeof import('node:fs/promises'), 'lstat' | 'rm' | 'unlink'>;
};

const UNTRACKED = '??';

function refuse(message: string, code: string): AppError {
  return new AppError(message, { code, statusCode: 400 });
}

function runGitOnFile({ repositoryRootPath, file, runCommand }: SelectedFileInput, args: string[]) {
  return runCommand('git', ['--literal-pathspecs', ...args, '--', file], { cwd: repositoryRootPath });
}

/**
 * Returns the two-letter status codes git lists for exactly this path.
 * Asked about a folder, git answers with the files inside it, so matching
 * `entry.slice(3) === input.file` ensures we only act on the exact listed path.
 */
async function readStatusCodes(input: SelectedFileInput): Promise<string[]> {
  const { stdout } = await runGitOnFile(input, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']);
  return stdout
    .split('\0')
    .filter((entry) => entry.slice(3) === input.file)
    .map((entry) => entry.slice(0, 2));
}

async function removeUntracked({ repositoryRootPath, file, fileSystem }: SelectedFileInput): Promise<void> {
  const absolutePath = path.join(repositoryRootPath, file);
  // Git ends a path with `/` only for a nested repository listed as a single entry.
  if (file.endsWith('/')) {
    await fileSystem.rm(absolutePath, { recursive: true, force: true });
  } else {
    await fileSystem.unlink(absolutePath);
  }
}

/**
 * Checks whether a directory/file/symlink already occupies the path (or one of
 * its parent directories) where git would restore a committed file.
 */
async function inspectPlace({ repositoryRootPath, file, fileSystem }: SelectedFileInput): Promise<'empty' | 'file' | 'taken'> {
  const names = file.split('/');
  for (let depth = 1; depth <= names.length; depth += 1) {
    try {
      const stats = await fileSystem.lstat(path.join(repositoryRootPath, ...names.slice(0, depth)));
      const isFileItself = depth === names.length;
      if (stats.isDirectory() === isFileItself) return 'taken';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'empty';
      throw error;
    }
  }
  return 'file';
}

/** Used by the Git routes module to delete an exact untracked entry selected in the Changes list. */
export async function deleteUntrackedFile(input: SelectedFileInput): Promise<void> {
  const codes = await readStatusCodes(input);
  if (!codes.includes(UNTRACKED)) {
    throw refuse(`"${input.file}" is not listed as a new file, so nothing was deleted.`, 'GIT_FILE_NOT_UNTRACKED');
  }
  await removeUntracked(input);
}

/** Used by the Git routes module to revert an exact selected entry back to HEAD (including staged changes). */
export async function discardFileChanges(input: SelectedFileInput): Promise<void> {
  const codes = await readStatusCodes(input);
  if (codes.length === 0) {
    throw refuse(`"${input.file}" has no changes to discard.`, 'GIT_FILE_NOT_CHANGED');
  }

  const code = codes.find((candidate) => candidate !== UNTRACKED);
  if (!code) {
    await removeUntracked(input);
    return;
  }

  if (code.includes('U') || code === 'AA' || code === 'DD') {
    throw refuse(`"${input.file}" has a merge conflict. Resolve it before discarding changes.`, 'GIT_FILE_CONFLICTED');
  }

  if (/[DT]/.test(code)) {
    const place = await inspectPlace(input);
    if (place === 'taken') {
      throw refuse(`Something new has taken the place of "${input.file}". Move it before discarding changes.`, 'GIT_FILE_PLACE_TAKEN');
    }
    if (place === 'file' && code.includes('D')) {
      throw refuse(`"${input.file}" was deleted and created again. Untick it first, then discard its changes.`, 'GIT_FILE_RECREATED');
    }
  }

  if (!code.includes('A')) {
    await runGitOnFile(input, ['restore', '--source=HEAD', '--staged', '--worktree']);
  } else if (code.includes('D')) {
    await runGitOnFile(input, ['restore']);
  } else {
    await runGitOnFile(input, ['reset', 'HEAD']);
  }
}
