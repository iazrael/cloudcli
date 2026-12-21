import { promises as fs } from 'node:fs';
import path from 'node:path';

import { getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { AppError } from '@/shared/utils.js';

/**
 * Callbacks returned by `onProjectForceDeleting`:
 * - A plain function runs after the project delete commits.
 * - An object splits transactional DB work (`inTransaction`, committed atomically
 *   with deleting sessions and the project row) from post-commit disk cleanup (`afterCommit`).
 */
export type ProjectForceDeleteCallbacks =
  | (() => void | Promise<void>)
  | {
      inTransaction?: () => void;
      afterCommit?: () => void | Promise<void>;
    };

/**
 * Lifecycle hooks invoked when a project is soft-archived or force-deleted.
 *
 * Injected by the server composition root so consumer modules (such as Bots)
 * can disable scheduled jobs, abort active turns, and clean up disk storage
 * without `projects` statically importing those modules.
 */
export type ProjectDeleteLifecycleHook = {
  /** Called after `projects.isArchived` is set to 1 (`force = false`). */
  onProjectArchived?: (projectPath: string) => void | Promise<void>;
  /**
   * Called before `projectsDb.deleteProjectById` removes the project row
   * (`force = true`). May return an `afterCommit` callback or `{ inTransaction, afterCommit }`
   * so durable cleanup manifests commit atomically with the project deletion and roll
   * back if the project delete fails.
   */
  onProjectForceDeleting?: (
    projectPath: string,
  ) => void | ProjectForceDeleteCallbacks | Promise<void | ProjectForceDeleteCallbacks>;
};

let projectDeleteLifecycleHook: ProjectDeleteLifecycleHook | null = null;

/**
 * Registers (or clears with `null`) the project archive/force-delete lifecycle hook.
 *
 * Consumed by `server/index.ts` (composition root) and integration tests.
 */
export function setProjectDeleteLifecycleHook(hook: ProjectDeleteLifecycleHook | null): void {
  projectDeleteLifecycleHook = hook;
}

function uniqueJsonlPathsFromSessions(
  sessions: Array<{ jsonl_path: string | null }>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const row of sessions) {
    const raw = row.jsonl_path?.trim();
    if (!raw) {
      continue;
    }
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
    if (seen.has(absolute)) {
      continue;
    }
    seen.add(absolute);
    result.push(absolute);
  }

  return result;
}

async function unlinkJsonlIfExists(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return;
    }
    console.warn(`[project-delete] Failed to remove ${filePath}:`, (error as Error).message);
  }
}

/**
 * Loads all session rows for the project path and removes each distinct `jsonl_path` file on disk.
 */
export async function deleteSessionJsonlFilesForProjectPath(projectPath: string): Promise<void> {
  const sessions = sessionsDb.getSessionsByProjectPathIncludingArchived(projectPath);
  // Including the transcripts a session has left behind: editing a message on
  // a provider that rewinds by branching moves the session onto a copy, and
  // the row stops pointing at the file the replaced turns are still in.
  const paths = uniqueJsonlPathsFromSessions([
    ...sessions,
    ...sessions.flatMap((session) => sessionsDb
      .getSupersededTranscriptPaths(session.session_id)
      .map((jsonl_path) => ({ jsonl_path }))),
  ]);

  for (const filePath of paths) {
    await unlinkJsonlIfExists(filePath);
  }

  for (const session of sessions) {
    sessionsDb.clearSupersededProviderSessions(session.session_id);
  }
}

/**
 * - **Soft delete** (`force` false): set `isArchived` on the `projects` row (hide from the active list; DB only).
 * - **Force** (`force` true): for each session row for that `project_path`, delete the file at `jsonl_path`
 *   (when set), then remove session rows and the `projects` row.
 */
export async function deleteOrArchiveProject(projectId: string, force: boolean): Promise<void> {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  if (!force) {
    projectsDb.updateProjectIsArchivedById(projectId, true);
    await projectDeleteLifecycleHook?.onProjectArchived?.(row.project_path);
    return;
  }

  const forceDeleteHookResult = await projectDeleteLifecycleHook?.onProjectForceDeleting?.(row.project_path);
  const inTransaction = typeof forceDeleteHookResult === 'object' && forceDeleteHookResult !== null
    ? forceDeleteHookResult.inTransaction
    : undefined;
  const afterCommit = typeof forceDeleteHookResult === 'function'
    ? forceDeleteHookResult
    : forceDeleteHookResult?.afterCommit;

  await deleteSessionJsonlFilesForProjectPath(row.project_path);
  await sessionsService.deleteProviderProjectStorage(row.project_path);

  getConnection().transaction(() => {
    inTransaction?.();
    sessionsDb.deleteSessionsByProjectPath(row.project_path);
    projectsDb.deleteProjectById(projectId);
  })();

  if (typeof afterCommit === 'function') {
    await afterCommit();
  }
}

/**
 * Restores one archived project row back into the active project list.
 */
export function restoreArchivedProject(projectId: string): void {
  const row = projectsDb.getProjectById(projectId);
  if (!row) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  projectsDb.updateProjectIsArchivedById(projectId, false);
}
