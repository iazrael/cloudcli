import path from 'node:path';

import type { GitProcessRunner } from '@/shared/types.js';
import { AppError, getGitErrorDetails } from '@/shared/utils.js';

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

// Preserve leading/trailing spaces and only convert backslashes on Windows.
function normalizeRepositoryRelativeFilePath(filePath: string): string {
  return (path.sep === '\\' ? filePath.replace(/\\/g, '/') : filePath)
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

function isMissingHeadRevisionError(error: unknown): boolean {
  const details = getGitErrorDetails(error).toLowerCase();
  return (
    details.includes('unknown revision')
    || details.includes('ambiguous argument')
    || details.includes('needed a single revision')
    || details.includes('bad revision')
    || details.includes('not a valid object name')
  );
}

/** Used by the Git routes module and discard service to run git on one literal pathspec. */
export function runGitOnFile(
  repositoryRootPath: string,
  args: string[],
  file: string,
  runCommand: GitProcessRunner,
) {
  return runCommand('git', ['--literal-pathspecs', ...args, '--', file], { cwd: repositoryRootPath });
}

/** Used by the Git routes module to query porcelain status for one literal pathspec including untracked files. */
export function readFileStatus(
  repositoryRootPath: string,
  file: string,
  runCommand: GitProcessRunner,
) {
  return runGitOnFile(repositoryRootPath, ['status', '--porcelain', '--untracked-files=all'], file, runCommand);
}

/** Used by the Git routes module to format an untracked file, directory, or symlink as a diff preview. */
export async function readUntrackedDiffPreview(input: {
  repositoryRootPath: string;
  file: string;
  maxCharacters: number;
  fileSystem: Pick<typeof import('node:fs/promises'), 'lstat' | 'readlink' | 'readFile'>;
}): Promise<string> {
  const absolutePath = path.join(input.repositoryRootPath, input.file);
  const stats = await input.fileSystem.lstat(absolutePath);

  if (stats.isDirectory()) {
    return `Directory: ${input.file}\n(Cannot show diff for directories)`;
  }

  if (!stats.isSymbolicLink() && stats.size > input.maxCharacters) {
    // Untracked files are rendered by reading the whole file; a huge one
    // would be read into memory only to be truncated on the way out.
    return `--- /dev/null\n+++ b/${input.file}\n@@ -0,0 +1,1 @@\n+(new file, ${stats.size} bytes — too large to preview)`;
  }

  const fileContent = stats.isSymbolicLink()
    ? await input.fileSystem.readlink(absolutePath)
    : await input.fileSystem.readFile(absolutePath, 'utf-8');
  const lines = fileContent.split('\n');
  return `--- /dev/null\n+++ b/${input.file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}`;
}

/**
 * Used by the Git routes module to validate an exact selected file path and resolve its owning
 * git repository root for destructive `/discard` and `/delete-untracked` operations.
 */
export async function resolveSelectedRepositoryFile(input: {
  projectPath: string;
  file: unknown;
  runCommand: GitProcessRunner;
  fileSystem: Pick<typeof import('node:fs/promises'), 'access' | 'lstat' | 'rm' | 'unlink'>;
}): Promise<SelectedFileInput> {
  if (typeof input.file !== 'string' || !input.file || input.file.includes('\0')) {
    throw refuse('Invalid file path', 'INVALID_FILE_PATH');
  }
  const normalizedFile = normalizeRepositoryRelativeFilePath(input.file);
  const posixNormalized = path.posix.normalize(normalizedFile);
  if (
    posixNormalized === '.'
    || posixNormalized === './'
    || posixNormalized === '..'
    || posixNormalized.startsWith('../')
  ) {
    throw refuse('Invalid file path', 'INVALID_FILE_PATH');
  }

  try {
    await input.fileSystem.access(input.projectPath);
  } catch {
    throw new Error(`Project path not found: ${input.projectPath}`);
  }

  let repositoryRootPath: string;
  try {
    const { stdout: insideWorkTreeOutput } = await input.runCommand(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      { cwd: input.projectPath },
    );
    if (insideWorkTreeOutput.trim() !== 'true') {
      throw new AppError('Not a git repository', {
        code: 'NOT_A_GIT_REPOSITORY',
        statusCode: 400,
      });
    }
    const { stdout: topLevelOutput } = await input.runCommand(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd: input.projectPath },
    );
    repositoryRootPath = topLevelOutput.trim();
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_A_GIT_REPOSITORY') {
      throw error;
    }
    if (/not a git repository/i.test(getGitErrorDetails(error))) {
      throw new AppError('Not a git repository. Initialize a git repository with "git init" to use source control features.', {
        code: 'NOT_A_GIT_REPOSITORY',
        statusCode: 400,
      });
    }
    throw error;
  }

  return {
    repositoryRootPath,
    file: normalizedFile,
    runCommand: input.runCommand,
    fileSystem: input.fileSystem,
  };
}

/**
 * Returns the two-letter status codes git lists for exactly this path.
 * Asked about a folder, git answers with the files inside it, so matching
 * `entry.slice(3) === input.file` ensures we only act on the exact listed path.
 */
async function readStatusCodes(input: SelectedFileInput): Promise<string[]> {
  const { stdout } = await runGitOnFile(
    input.repositoryRootPath,
    ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'],
    input.file,
    input.runCommand,
  );
  return stdout
    .split('\0')
    .filter((entry) => entry.slice(3) === input.file)
    .map((entry) => entry.slice(0, 2));
}

async function hasHeadCommit(input: Pick<SelectedFileInput, 'repositoryRootPath' | 'runCommand'>): Promise<boolean> {
  try {
    await input.runCommand('git', ['rev-parse', '--verify', 'HEAD'], { cwd: input.repositoryRootPath });
    return true;
  } catch (error) {
    if (isMissingHeadRevisionError(error)) {
      return false;
    }
    throw error;
  }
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
    await runGitOnFile(input.repositoryRootPath, ['restore', '--source=HEAD', '--staged', '--worktree'], input.file, input.runCommand);
  } else if (code.includes('D')) {
    await runGitOnFile(input.repositoryRootPath, ['restore'], input.file, input.runCommand);
  } else if (await hasHeadCommit(input)) {
    await runGitOnFile(input.repositoryRootPath, ['reset', 'HEAD'], input.file, input.runCommand);
  } else {
    // Unborn HEAD (no commits yet): `git reset HEAD` fails, so unstage directly from the index.
    await runGitOnFile(input.repositoryRootPath, ['rm', '--cached', '-r', '--force'], input.file, input.runCommand);
  }
}
