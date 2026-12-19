/**
 * Worktree lifecycle, process-group `postCreate` runner, objective Git summary
 * collector, and per-repository serialized merge/cleanup coordinator.
 *
 * Consumers: `execution-kernel.service.ts`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { runGitCommand, worktreeServices } from '@/modules/worktrees/index.js';
import type { MergeWorktreeResult, RemoveWorktreeResult } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const POST_CREATE_TIMEOUT_MS = 180_000;
const SIGTERM_WAIT_MS = 5_000;
const SIGKILL_WAIT_MS = 2_000;
const DIFF_STAT_MAX_BYTES = 4_096;

/** Per-repository merge lock chains keyed by realpath(repositoryRoot). */
const repoMergeLocks = new Map<string, Promise<void>>();

/** Serializes async operations under one repository root key. */
export async function withRepoMergeLock<T>(repositoryRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = realpathSync(repositoryRoot);
  const previous = repoMergeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  repoMergeLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (repoMergeLocks.get(key) === tail) {
      repoMergeLocks.delete(key);
    }
  }
}

export type WorktreePostCreateHandle = {
  done: Promise<{ ok: boolean; stopped: boolean; skipped?: boolean; error?: string; outputTail?: string }>;
  cancel(): Promise<{ stopped: boolean }>;
  /**
   * Fresh termination attempt: `cancel()` memoizes its first verdict, so a
   * later caller (post-hoc stop confirmation) must re-check the group and
   * kill it again instead of replaying a stale `stopped: false`.
   */
  terminate(): Promise<{ stopped: boolean }>;
};

/** Reads optional `postCreate` commands from `nexus.config.json` or `.cloudcli/worktree.json`. */
export function readWorktreePostCreateCommands(repoRoot: string): (string | string[])[] {
  const candidates = [
    path.join(repoRoot, '.cloudcli', 'worktree.json'),
    path.join(repoRoot, 'nexus.config.json'),
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const config = parsed.postCreate ?? (parsed.worktree as Record<string, unknown> | undefined)?.postCreate;
    if (config == null) continue;
    const commands = Array.isArray(config) ? config : [config];
    return commands.map(command => {
      if (typeof command === 'string' && command.trim()) return command;
      if (Array.isArray(command) && command.every(arg => typeof arg === 'string') && command[0]?.trim()) {
        return command as string[];
      }
      throw new AppError('Invalid postCreate command', { code: 'INVALID_POST_CREATE', statusCode: 400 });
    });
  }
  return [];
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isProcessGroupAlive(pid);
}

/**
 * Runs a single `postCreate` command inside its own POSIX process group so
 * cancellation can terminate the entire tree and verify exit before rollback.
 */
export function spawnPostCreateProcessGroup(
  command: string | string[],
  cwd: string,
  options: { timeoutMs?: number; sigtermWaitMs?: number; sigkillWaitMs?: number } = {},
): WorktreePostCreateHandle {
  const timeoutMs = options.timeoutMs ?? POST_CREATE_TIMEOUT_MS;
  const sigtermWaitMs = options.sigtermWaitMs ?? SIGTERM_WAIT_MS;
  const sigkillWaitMs = options.sigkillWaitMs ?? SIGKILL_WAIT_MS;

  let child: ChildProcess | null = null;
  let outputTail = '';
  let cancelRequested = false;
  let cancelPromise: Promise<{ stopped: boolean }> | null = null;

  const terminateGroup = async (): Promise<{ stopped: boolean }> => {
    const pid = child?.pid;
    if (!pid) return { stopped: true };
    if (!isProcessGroupAlive(pid)) return { stopped: true };

    try {
      process.kill(-pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { stopped: true };
    }
    if (await waitForGroupExit(pid, sigtermWaitMs)) {
      return { stopped: true };
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { stopped: true };
    }
    const stopped = await waitForGroupExit(pid, sigkillWaitMs);
    return { stopped };
  };

  const cancel = (): Promise<{ stopped: boolean }> => {
    cancelRequested = true;
    if (!cancelPromise) {
      cancelPromise = terminateGroup();
    }
    return cancelPromise;
  };

  const done = new Promise<{ ok: boolean; stopped: boolean; error?: string; outputTail?: string }>((resolve) => {
    try {
      const [program, ...args] = Array.isArray(command) ? command : ['/bin/sh', '-c', command];
      const env = { ...process.env };
      delete env.CLOUDCLI_EXECUTION_TOKEN;
      child = spawn(program, args, {
        env,
        cwd,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        stopped: true,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const appendOutput = (chunk: Buffer) => {
      outputTail = (outputTail + chunk.toString('utf8')).slice(-4096);
    };
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    const timer = setTimeout(() => {
      void cancel().then(({ stopped }) => {
        resolve({
          ok: false,
          stopped,
          error: stopped
            ? `postCreate timed out after ${Math.round(timeoutMs / 1000)}s and process group exited`
            : `postCreate timed out after ${Math.round(timeoutMs / 1000)}s and process group could not be confirmed stopped`,
          outputTail,
        });
      });
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, stopped: true, error: error.message, outputTail });
    });

    child.once('close', async (code, signal) => {
      clearTimeout(timer);
      if (cancelRequested) {
        const result = await cancel();
        resolve({
          ok: false,
          stopped: result.stopped,
          error: result.stopped
            ? 'postCreate cancelled and process group exited'
            : 'postCreate cancel could not confirm process group exit',
          outputTail,
        });
        return;
      }
      // Make sure no detached grandchild outlived the shell wrapper.
      const pid = child?.pid;
      const stopped = pid && process.platform !== 'win32'
        ? (!isProcessGroupAlive(pid) || await waitForGroupExit(pid, 300))
        : true;
      if (code === 0 && stopped) {
        resolve({ ok: true, stopped: true, outputTail });
      } else {
        resolve({
          ok: false,
          stopped,
          error: !stopped
            ? 'postCreate exited with surviving child processes in process group'
            : `postCreate exited with code=${code ?? 'null'} signal=${signal ?? 'none'}`,
          outputTail,
        });
      }
    });
  });

  return { done, cancel, terminate: () => terminateGroup() };
}

/** Reads the current branch name (null on detached HEAD) and HEAD commit SHA. */
export async function readGitAnchors(directory: string): Promise<{ branch: string | null; headCommitSha: string | null }> {
  let branch: string | null = null;
  let headCommitSha: string | null = null;
  try {
    const branchRes = await runGitCommand(['rev-parse', '--abbrev-ref', 'HEAD'], directory);
    const trimmed = branchRes.stdout.trim();
    branch = trimmed && trimmed !== 'HEAD' ? trimmed : null;
  } catch {
    console.warn('[Execution] Could not read current branch');
    branch = null;
  }
  try {
    const shaRes = await runGitCommand(['rev-parse', 'HEAD'], directory);
    const trimmed = shaRes.stdout.trim();
    headCommitSha = trimmed || null;
  } catch {
    console.warn('[Execution] Could not read HEAD');
    headCommitSha = null;
  }
  return { branch, headCommitSha };
}

/** Creates an isolated linked Git worktree anchored to the current base branch and SHA. */
export async function createExecutionWorktree(input: {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
  worktreePath?: string | null;
}): Promise<{
  worktreePath: string;
  worktreeBranch: string;
  createdBranch: boolean;
  baseBranch: string | null;
  baseCommitSha: string | null;
}> {
  const baseAnchors = await readGitAnchors(input.projectPath);
  const startPoint = input.baseBranch?.trim() || baseAnchors.branch || baseAnchors.headCommitSha || undefined;
  const created = await worktreeServices.create({
    projectPath: input.projectPath,
    branch: input.branch,
    baseBranch: startPoint ?? null,
  });
  let baseCommitSha = baseAnchors.headCommitSha;
  if (input.baseBranch?.trim()) {
    try {
      const resolved = await runGitCommand(['rev-parse', input.baseBranch.trim()], input.projectPath);
      if (resolved.stdout.trim()) baseCommitSha = resolved.stdout.trim();
    } catch {
      console.warn('[Execution] Could not resolve base branch, using HEAD');
      // Fall back to current HEAD anchor if ref cannot be resolved independently.
    }
  }
  return {
    worktreePath: created.worktreePath,
    createdBranch: created.createdBranch,
    worktreeBranch: created.branch || input.branch,
    baseBranch: input.baseBranch?.trim() || baseAnchors.branch,
    baseCommitSha,
  };
}

export type ExecutionGitSummary = {
  headCommitSha: string | null;
  commitsAhead: number | null;
  uncommittedFilesCount: number | null;
  diffStat: string;
};

/** Collects an objective, bounded Git summary for a task's working directory. */
export async function collectGitSummary(
  directory: string,
  baseCommitSha?: string | null,
): Promise<ExecutionGitSummary> {
  if (!existsSync(directory)) {
    return {
      headCommitSha: null,
      commitsAhead: null,
      uncommittedFilesCount: null,
      diffStat: '',
    };
  }
  const { headCommitSha } = await readGitAnchors(directory);
  let uncommittedFilesCount: number | null = null;
  try {
    const statusRes = await runGitCommand(['status', '--porcelain'], directory);
    uncommittedFilesCount = statusRes.stdout.split('\n').filter((line) => line.trim().length > 0).length;
  } catch {
    console.warn('[Execution] Could not read working tree status');
    uncommittedFilesCount = null;
  }

  let commitsAhead: number | null = null;
  let diffStat = '';
  if (baseCommitSha) {
    try {
      const countRes = await runGitCommand(['rev-list', '--count', `${baseCommitSha}..HEAD`], directory);
      const parsed = Number.parseInt(countRes.stdout.trim(), 10);
      commitsAhead = Number.isFinite(parsed) ? parsed : null;
    } catch {
      console.warn('[Execution] Could not count commits');
      commitsAhead = null;
    }
    try {
      const diffRes = await runGitCommand(['diff', '--stat', `${baseCommitSha}..HEAD`], directory);
      diffStat = diffRes.stdout.slice(0, DIFF_STAT_MAX_BYTES);
    } catch {
      console.warn('[Execution] Could not read committed diff');
      diffStat = '';
    }
  } else {
    try {
      const diffRes = await runGitCommand(['diff', '--stat'], directory);
      diffStat = diffRes.stdout.slice(0, DIFF_STAT_MAX_BYTES);
    } catch {
      console.warn('[Execution] Could not read working tree diff');
      diffStat = '';
    }
  }

  return { headCommitSha, commitsAhead, uncommittedFilesCount, diffStat };
}

export type ControlledMergeOutcome = {
  outcome: 'merged' | 'merged_cleanup_failed';
  mergeCommitSha: string | null;
  targetBranch: string;
  mergedBranch: string;
  removedWorktree: RemoveWorktreeResult | null;
  deletedBranch: boolean;
  cleanupError: string | null;
};

/**
 * Controlled `task_merge`: verifies pinned base branch, source branch, and
 * expected HEAD SHA under a per-repository merge lock before delegating to
 * `worktreeServices.merge` with exact `deleteBranch` passthrough.
 */
export async function mergeExecutionWorktree(input: {
  projectPath: string;
  worktreePath: string;
  expectedBaseBranch: string | null;
  baseCommitSha: string | null;
  expectedSourceBranch: string | null;
  expectedHeadSha?: string | null;
  approvedTarget?: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
  deleteBranch?: boolean;
}): Promise<ControlledMergeOutcome> {
  const { repositoryRoot } = await worktreeServices.list({ projectPath: input.projectPath });
  return withRepoMergeLock(repositoryRoot, async () => {
    if (!input.expectedBaseBranch || !input.baseCommitSha || !input.expectedSourceBranch || !input.expectedHeadSha) {
      throw new AppError('缺少合并锚点', { code: 'WORKTREE_MISSING_ANCHOR', statusCode: 409 });
    }
    const mainAnchors = await readGitAnchors(repositoryRoot);
    if (input.approvedTarget && mainAnchors.headCommitSha !== input.approvedTarget) {
      throw new AppError('审批后目标提交已变化', { code: 'WORKTREE_HEAD_DRIFT', statusCode: 409 });
    }
    if (input.expectedBaseBranch && mainAnchors.branch !== input.expectedBaseBranch) {
      throw new AppError(
        `Main worktree is currently on "${mainAnchors.branch ?? 'detached HEAD'}", expected "${input.expectedBaseBranch}".`,
        {
          code: 'WORKTREE_TARGET_BRANCH_MISMATCH',
          statusCode: 409,
          details: { actualBranch: mainAnchors.branch, expectedBranch: input.expectedBaseBranch },
        },
      );
    }

    // Sibling tasks may already have advanced the target. Both tips must retain the original base.
    for (const directory of [repositoryRoot, input.worktreePath]) {
      try {
        await runGitCommand(['merge-base', '--is-ancestor', input.baseCommitSha, 'HEAD'], directory);
      } catch (cause) {
        throw new AppError('无法确认合并基准仍在提交历史中', {
          code: 'WORKTREE_BASE_DRIFT', statusCode: 409, details: { directory, cause: String(cause) },
        });
      }
    }
    const sourceAnchors = await readGitAnchors(input.worktreePath);
    if (input.expectedSourceBranch && sourceAnchors.branch !== input.expectedSourceBranch) {
      throw new AppError(
        `Source worktree is currently on "${sourceAnchors.branch ?? 'detached HEAD'}", expected "${input.expectedSourceBranch}".`,
        {
          code: 'WORKTREE_SOURCE_BRANCH_MISMATCH',
          statusCode: 409,
          details: { actualBranch: sourceAnchors.branch, expectedBranch: input.expectedSourceBranch },
        },
      );
    }

    if (input.expectedHeadSha && sourceAnchors.headCommitSha !== input.expectedHeadSha) {
      throw new AppError(
        `Source worktree HEAD drifted from "${input.expectedHeadSha}" to "${sourceAnchors.headCommitSha ?? 'unknown'}".`,
        {
          code: 'WORKTREE_HEAD_DRIFT',
          statusCode: 409,
          details: { expectedHeadSha: input.expectedHeadSha, actualHeadSha: sourceAnchors.headCommitSha },
        },
      );
    }

    const mergeResult: MergeWorktreeResult = await worktreeServices.merge({
      projectPath: repositoryRoot,
      worktreePath: input.worktreePath,
      squash: input.squash ?? false,
      message: input.message ?? null,
      removeAfterMerge: input.removeAfterMerge ?? false,
      deleteBranch: input.deleteBranch ?? false,
    });

    const afterAnchors = await readGitAnchors(repositoryRoot);
    const cleanupFailed = Boolean(input.removeAfterMerge && mergeResult.cleanupError);

    return {
      outcome: cleanupFailed ? 'merged_cleanup_failed' : 'merged',
      mergeCommitSha: afterAnchors.headCommitSha,
      targetBranch: mergeResult.targetBranch,
      mergedBranch: mergeResult.mergedBranch,
      removedWorktree: mergeResult.removedWorktree,
      deletedBranch: mergeResult.removedWorktree?.branchDeleted ?? false,
      cleanupError: mergeResult.cleanupError,
    };
  });
}

/** Removes a linked worktree and optionally its branch. */
export async function cleanupExecutionWorktree(input: {
  expectedBranch: string;
  projectPath: string;
  worktreePath: string;
  deleteBranch?: boolean;
  force?: boolean;
}): Promise<RemoveWorktreeResult> {
  return worktreeServices.remove({
    expectedBranch: input.expectedBranch,
    projectPath: input.projectPath,
    worktreePath: input.worktreePath,
    deleteBranch: input.deleteBranch ?? false,
    force: input.force ?? false,
  });
}
