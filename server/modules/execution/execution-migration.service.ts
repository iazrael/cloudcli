/**
 * One-shot migration from the legacy disk-backed execution store
 * (`~/.cloudcli/executions/<runId>/state.json` and `.cancellations/*.json`)
 * into SQLite tables. Preserves the original `events.jsonl` paths and keeps
 * fail-closed semantics when any legacy record or tombstone JSON is corrupt.
 *
 * Consumers: `execution-kernel.service.ts` during startup initialization.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { executionsDb } from '@/modules/database/index.js';
import type { ExecutionTaskState } from '@/modules/database/index.js';

const MIGRATION_MARKER = '.migrated-v2';
const EXTERNAL_PRINCIPAL_PREFIX = 'external:';

const legacyIdentifier = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);
const legacyStateSchema = z.enum(['running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'interrupted']);
const legacyRecordSchema = z.object({
  version: z.literal(1),
  runId: legacyIdentifier,
  sessionId: legacyIdentifier,
  requestId: legacyIdentifier,
  fingerprint: z.string(),
  provider: z.string(),
  model: z.string(),
  cwd: z.string(),
  state: legacyStateSchema,
  stopConfirmed: z.boolean(),
  response: z.string(),
  error: z.string().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
});

export type LegacyMigrationResult = {
  migratedRuns: number;
  migratedTombstones: number;
  recoveryBlocked: boolean;
  alreadyMigrated: boolean;
  corruptEntries: string[];
};

/**
 * Migrates legacy `~/.cloudcli/executions` records and cancellation tombstones
 * into SQLite once. Uses `principalKey` for the external caller principal.
 */
export function migrateLegacyExecutionStore(input: {
  directory: string;
  externalPrincipalKey: string;
  defaultUserId: number | null;
}): LegacyMigrationResult {
  const directory = path.resolve(input.directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const markerPath = path.join(directory, MIGRATION_MARKER);
  if (existsSync(markerPath)) {
    return {
      migratedRuns: 0,
      migratedTombstones: 0,
      recoveryBlocked: false,
      alreadyMigrated: true,
      corruptEntries: [],
    };
  }

  let migratedTombstones = 0;
  let migratedRuns = 0;
  const corruptEntries: string[] = [];

  const principalKey = input.externalPrincipalKey.startsWith(EXTERNAL_PRINCIPAL_PREFIX)
    ? input.externalPrincipalKey
    : `${EXTERNAL_PRINCIPAL_PREFIX}${input.externalPrincipalKey}`;

  const cancellationDirectory = path.join(directory, '.cancellations');
  if (existsSync(cancellationDirectory)) {
    for (const entry of readdirSync(cancellationDirectory)) {
      if (!entry.endsWith('.json')) continue;
      const fullPath = path.join(cancellationDirectory, entry);
      try {
        const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as { requestId?: unknown };
        const requestId = legacyIdentifier.parse(raw.requestId);
        executionsDb.putCancellationTombstone({
          principalKey,
          requestId,
          userId: input.defaultUserId,
          reason: 'migrated_legacy_tombstone',
        });
        migratedTombstones += 1;
      } catch (error) {
        corruptEntries.push(`.cancellations/${entry}`);
        console.error(`[ExecutionMigration] 取消墓碑迁移失败：${entry}；新派发已阻断`, error);
      }
    }
  }

  const records = new Map<string, z.infer<typeof legacyRecordSchema>[]>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const statePath = path.join(directory, entry.name, 'state.json');
    if (!existsSync(statePath)) continue;
    let record: z.infer<typeof legacyRecordSchema>;
    try {
      record = legacyRecordSchema.parse(JSON.parse(readFileSync(statePath, 'utf8')));
    } catch (error) {
      corruptEntries.push(entry.name);
      console.error(`[ExecutionMigration] 运行记录迁移失败：${entry.name}；新派发已阻断`, error);
      continue;
    }
    if (record.runId !== entry.name) {
      corruptEntries.push(entry.name);
      console.error(`[ExecutionMigration] 运行记录目录与 runId 不符：${entry.name}`);
      continue;
    }
    const group = records.get(record.sessionId) ?? [];
    group.push(record);
    records.set(record.sessionId, group);
  }

  for (const group of records.values()) {
    // Directory names are random run IDs. Only the last chronological attempt owns the task.
    const invalidTime = group.some((row) => !Number.isFinite(Date.parse(row.startedAt)));
    group.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    const latest = group[group.length - 1];
    if (invalidTime || (group.length > 1 && Date.parse(group[group.length - 2].startedAt) === Date.parse(latest.startedAt))) {
      latest.stopConfirmed = false;
      latest.error = '旧执行记录无法确定最新轮次，请核对引擎现场';
    }
    // Import the latest attempt first: it alone projects onto the task, so a
    // partially completed earlier migration (its run rows already present and
    // skipped below) can never let an older confirmed record overwrite the
    // task back into a continue-able terminal state.
    const ordered = [...group].sort((a, b) => (a === latest ? 1 : b === latest ? -1 : 0));
    for (const record of ordered) {
      if (executionsDb.getRunById(record.runId)) {
        // Repair a partial migration whose task projection regressed to an
        // older run while its latest run row was already imported.
        if (record === latest) {
          const regressed = executionsDb.getTaskByWorkerSessionId(record.sessionId);
          if (regressed && regressed.current_run_id !== record.runId) {
            const state: ExecutionTaskState = record.stopConfirmed ? record.state : 'interrupted';
            const errorText = record.stopConfirmed
              ? (record.error ?? null)
              : (record.error ?? '执行服务重启，无法确认原执行已停止；请核对引擎现场');
            executionsDb.updateTask(regressed.task_id, {
              state,
              stop_confirmed: record.stopConfirmed ? 1 : 0,
              current_run_id: record.runId,
              error: errorText,
              ended_at: record.endedAt ?? null,
              summary_json: JSON.stringify({ responseExcerpt: record.response.slice(-8192) }),
            });
          }
        }
        continue;
      }
      const eventsPath = path.join(directory, record.runId, 'events.jsonl');
      const state: ExecutionTaskState = record.stopConfirmed ? record.state : 'interrupted';
      const errorText = record.stopConfirmed
        ? (record.error ?? null)
        : (record.error ?? '执行服务重启，无法确认原执行已停止；请核对引擎现场');

      const existingTask = executionsDb.getTaskByWorkerSessionId(record.sessionId);
      if (existingTask) {
        const attemptNo = executionsDb.getNextAttemptNo(existingTask.task_id);
        executionsDb.insertRun({
          run_id: record.runId,
          task_id: existingTask.task_id,
          principal_key: principalKey,
          request_id: record.requestId,
          request_fingerprint: record.fingerprint,
          trigger: 'continue',
          attempt_no: attemptNo,
          prompt: '',
          state,
          stop_confirmed: record.stopConfirmed ? 1 : 0,
          response_preview: record.response,
          events_path: eventsPath,
          error: errorText,
          started_at: record.startedAt,
          ended_at: record.endedAt ?? null,
        });
        // Only the group's latest attempt may project onto the task; an
        // older confirmed record must never flip it back to a continue-able
        // terminal state.
        if (record === latest) {
          executionsDb.updateTask(existingTask.task_id, {
            state,
            stop_confirmed: record.stopConfirmed ? 1 : 0,
            current_run_id: record.runId,
            error: errorText,
            ended_at: record.endedAt ?? null,
            summary_json: JSON.stringify({ responseExcerpt: record.response.slice(-8192) }),
          });
        }
      } else {
        const taskId = record.runId;
        executionsDb.createTaskWithRun({
          task: {
            task_id: taskId,
            principal_key: principalKey,
            request_id: record.requestId,
            request_fingerprint: record.fingerprint,
            user_id: input.defaultUserId,
            caller_type: 'external',
            coordinator_session_id: null,
            parent_task_id: null,
            batch_id: null,
            depth: 0,
            project_path: record.cwd,
            workspace_mode: 'inplace',
            cwd: record.cwd,
            worktree_path: null,
            worktree_branch: null,
            base_branch: null,
            base_commit_sha: null,
            worktree_created: 0,
            worktree_cleaned_at: null,
            provider: record.provider,
            model: record.model,
            effort: null,
            permission_mode: 'default',
            worker_session_id: record.sessionId,
            notify_mode: 'none',
            timeout_sec: null,
            state,
            stop_confirmed: record.stopConfirmed ? 1 : 0,
            current_run_id: record.runId,
            last_head_commit_sha: null,
            summary_json: JSON.stringify({ responseExcerpt: record.response.slice(-8192) }),
            error: errorText,
            started_at: record.startedAt,
            ended_at: record.endedAt ?? null,
          },
          run: {
            run_id: record.runId,
            task_id: taskId,
            principal_key: principalKey,
            request_id: record.requestId,
            request_fingerprint: record.fingerprint,
            trigger: 'dispatch',
            attempt_no: 1,
            prompt: '',
            state,
            stop_confirmed: record.stopConfirmed ? 1 : 0,
            response_preview: record.response,
            events_path: eventsPath,
            error: errorText,
            started_at: record.startedAt,
            ended_at: record.endedAt ?? null,
          },
        });
      }
      migratedRuns += 1;
    }
  }

  // Only write the marker when no corrupt files were encountered so an operator
  // can fix bad files and restart to re-attempt migration cleanly.
  const recoveryBlocked = corruptEntries.length > 0;
  if (!recoveryBlocked) {
    writeFileSync(
      markerPath,
      `${JSON.stringify({ migratedAt: new Date().toISOString(), migratedRuns, migratedTombstones })}\n`,
      { mode: 0o600 },
    );
  }

  return {
    migratedRuns,
    migratedTombstones,
    recoveryBlocked,
    alreadyMigrated: false,
    corruptEntries,
  };
}
