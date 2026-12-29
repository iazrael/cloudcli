import { promises as fs } from 'node:fs';
import path from 'node:path';

import { getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { isRetiredProvider, PROVIDER_RETIRED_MESSAGE } from '@/shared/index.js';
import { AppError, normalizeProjectPath } from '@/shared/utils.js';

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
 * Reference-counted set of normalized `project_path` keys currently executing a
 * force-delete (`force = true`). Checked synchronously by callers across modules
 * to close the async window between issuing aborts, cleaning disk storage, and
 * committing the SQLite project deletion.
 */
const forceDeletingProjectCounts = new Map<string, number>();

/**
 * Returns true while `deleteOrArchiveProject(projectId, true)` is actively in
 * flight for `projectPath`.
 *
 * Consumed by `bots`, `scheduled-jobs`, and `websocket` modules to prevent new
 * scheduled job claims/launches, Bot creation, and chat turns from starting
 * during async disk cleanup.
 */
export function isProjectForceDeleting(projectPath: string): boolean {
  const trimmed = projectPath.trim();
  if (!trimmed) {
    return false;
  }
  const normalized = normalizeProjectPath(trimmed);
  return (forceDeletingProjectCounts.get(normalized) ?? 0) > 0;
}

function enterProjectForceDeleteGuard(projectPath: string): () => void {
  const normalized = normalizeProjectPath(projectPath);
  forceDeletingProjectCounts.set(
    normalized,
    (forceDeletingProjectCounts.get(normalized) ?? 0) + 1,
  );
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (forceDeletingProjectCounts.get(normalized) ?? 0) - 1;
    if (remaining <= 0) {
      forceDeletingProjectCounts.delete(normalized);
    } else {
      forceDeletingProjectCounts.set(normalized, remaining);
    }
  };
}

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
 * - **Force** (`force` true): reject projects containing retired provider history, otherwise
 *   delete each session's `jsonl_path` (when set), session rows, and the `projects` row.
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

  // This includes archived sessions and uses their persisted provider, not the
  // active provider registry or native session id. Refuse before notifying
  // lifecycle hooks: even the active sessions in this project must be untouched
  // if the project contains history that is now read-only.
  if (sessionsDb.getSessionsByProjectPathIncludingArchived(row.project_path)
    .some((session) => isRetiredProvider(session.provider))) {
    throw new AppError(`${PROVIDER_RETIRED_MESSAGE} This project may be archived but not permanently deleted.`, {
      code: 'PROVIDER_RETIRED',
      statusCode: 410,
    });
  }

  // Synchronously erect the project force-delete launch barrier BEFORE awaiting
  // aborts or disk cleanup so no new scheduled job, Bot, or turn can start
  // during the async cleanup window. Always released in `finally` so a failed
  // force-delete restores normal scheduling without mutating DB state.
  const releaseForceDeleteGuard = enterProjectForceDeleteGuard(row.project_path);
  try {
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
  } finally {
    releaseForceDeleteGuard();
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
