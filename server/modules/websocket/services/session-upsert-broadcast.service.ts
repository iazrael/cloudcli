import path from 'node:path';

import { executionsDb, hasConnection, projectsDb, scheduledJobsDb, sessionsDb } from '@/modules/database/index.js';
import { generateDisplayName } from '@/modules/projects/index.js';
import { getImSessionPlatformLookup } from '@/modules/providers/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type { ScheduledJobsChangedEvent, SessionRemovedEvent, SessionUpsertedEvent } from '@/shared/types.js';

/**
 * The single producer of the `session_upserted` delta.
 *
 * The event carries everything a sidebar needs to upsert a session in place
 * (its summary plus the owning project's metadata), so clients never refetch
 * the whole project list because one transcript changed on disk.
 *
 * It used to be built in two places — the on-disk sessions watcher and the
 * chat run registry — and only the registry's copy set `providerSessionId`.
 * That field is how the client notices a row it is showing has been merged
 * into its canonical app-session row, so a merge announced by any other path
 * left a stale duplicate in the sidebar. One builder, one shape.
 */
async function buildSessionUpsertedEvent(
  sessionIdOrProviderSessionId: string,
  options: { metadataOnly?: boolean } = {},
): Promise<SessionUpsertedEvent | null> {
  // Resolving by provider id first covers the watcher, which only ever sees
  // the id written in the transcript. For a row where the two ids are equal
  // — legacy rows, and any session indexed from disk before its mapping
  // existed — both lookups land on the same row anyway.
  const row = sessionsDb.getSessionByProviderSessionId(sessionIdOrProviderSessionId)
    ?? sessionsDb.getSessionById(sessionIdOrProviderSessionId);
  if (!row || row.isArchived) {
    return null;
  }

  const projectPath = row.project_path;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  if (project?.isArchived) {
    return null;
  }
  const displayName = project?.custom_project_name?.trim()
    ? project.custom_project_name
    : await generateDisplayName(path.basename(projectPath ?? '') || (projectPath ?? ''), projectPath);
  const imLookup = getImSessionPlatformLookup();
  const imChannelType = imLookup ? (imLookup([row.session_id]).get(row.session_id) ?? null) : null;
  const scheduledJobId = hasConnection()
    ? (scheduledJobsDb.getScheduledJobSessionIds([row.session_id]).get(row.session_id) ?? null)
    : null;

  return {
    kind: 'session_upserted',
    sessionId: row.session_id,
    providerSessionId: row.provider_session_id ?? null,
    // The column is a plain TEXT and typed as `string` on the row, but only
    // provider adapters ever write it.
    provider: row.provider as SessionUpsertedEvent['provider'],
    ...(options.metadataOnly ? { metadataOnly: true } : {}),
    session: {
      id: row.session_id,
      summary: row.custom_name || '',
      messageCount: 0,
      lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
      worktreePath: row.worktree_path,
      worktreeBranch: row.worktree_branch,
      isPinned: Boolean(row.isPinned),
      forkedFromSessionId: row.forked_from_session_id ?? null,
      forkAncestors: row.forked_from_session_id ? sessionsDb.getForkAncestors(row.session_id) : [],
      orchestrationParentSessionId: hasConnection()
        ? (executionsDb.getTaskByWorkerSessionId(row.session_id)?.coordinator_session_id ?? null)
        : null,
      botId: row.bot_id ?? null,
      imChannelType,
      scheduledJobId,
    },
    project: project
      ? {
        projectId: project.project_id,
        path: project.project_path,
        fullPath: project.project_path,
        displayName,
        isStarred: Boolean(project.isStarred),
      }
      : null,
    timestamp: new Date().toISOString(),
  };
}

function sendToConnectedClients(payloads: string[]): void {
  if (payloads.length === 0) {
    return;
  }

  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      for (const payload of payloads) {
        client.send(payload);
      }
    }
  });
}

/**
 * Announces one session. Used by the chat run registry when a run reports its provider-native id.
 *
 * `metadataOnly` marks a delta that carries a new session name and nothing
 * else: the client takes the title and leaves the transcript, the attention
 * mark and the list order alone. The OpenCode runtime uses it for the name
 * the engine generated for a session.
 */
export async function broadcastSessionUpserted(
  sessionIdOrProviderSessionId: string,
  options: { metadataOnly?: boolean } = {},
): Promise<void> {
  const event = await buildSessionUpsertedEvent(sessionIdOrProviderSessionId, options);
  if (event) {
    sendToConnectedClients([JSON.stringify(event)]);
  }
}

/**
 * Announces that sessions left the active list (archived or deleted). Used by
 * the providers module — the auto-archive runner (manual run + hourly
 * scheduler) and the single-session archive/delete service. One frame carries
 * the whole batch so a 22-session archive is a single fan-out.
 */
export function broadcastSessionRemoved(sessionIds: string[]): void {
  if (sessionIds.length === 0) {
    return;
  }

  const event: SessionRemovedEvent = {
    kind: 'session_removed',
    sessionIds,
    timestamp: new Date().toISOString(),
  };
  sendToConnectedClients([JSON.stringify(event)]);
}

/**
 * Announces that the server just started a session's queued message as a new
 * turn. Used by the scheduled-messages dispatcher, the only sender of queued
 * messages. Pages drop their copy of the queued card and, when they are
 * showing that session, echo a matching local message. The optional fingerprint
 * identifies the submitted content without broadcasting one user's text to all pages.
 */
export function broadcastQueuedMessageDispatched(sessionId: string, messageFingerprint?: string): void {
  const payload = JSON.stringify({
    kind: 'queued_message_dispatched', sessionId,
    ...(messageFingerprint ? { messageFingerprint } : {}),
  });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(payload);
    } catch (error) {
      // The provider must still receive this claimed turn if a page disconnects
      // during its echo; retrying the message would risk duplicate execution.
      console.error('[QueuedMessages] Dispatch notification failed', { sessionId,
        error: error instanceof Error ? error.message : String(error) });
    }
  });
}

/**
 * Announces that a session's scheduled-message list changed (created,
 * cancelled, claimed by the dispatcher, or failed). Pages re-read that
 * session's list; the broadcast carries no message text.
 */
export function broadcastScheduledMessagesChanged(sessionId: string): void {
  const payload = JSON.stringify({
    kind: 'scheduled_messages_changed', sessionId,
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(payload);
    } catch (error) {
      console.error('[ScheduledMessages] Change notification failed', { sessionId,
        error: error instanceof Error ? error.message : String(error) });
    }
  });
}

/**
 * Announces that the scheduled-job list changed. Used by the scheduled-jobs
 * module on create/update/delete (REST and agent MCP alike) and after the
 * dispatcher fires jobs, since firing moves `nextRunAt` and disables one-offs.
 */
export function broadcastScheduledJobsChanged(): void {
  const event: ScheduledJobsChangedEvent = {
    kind: 'scheduled_jobs_changed',
    timestamp: new Date().toISOString(),
  };
  sendToConnectedClients([JSON.stringify(event)]);
}

/**
 * Announces a batch of sessions. Used by the providers module's sessions
 * watcher, whose debounced flush can carry dozens of ids at once — the client
 * set is walked once for the whole batch rather than once per session.
 */
export async function broadcastSessionUpsertedBatch(
  sessionIds: Iterable<string>,
): Promise<void> {
  const payloads: string[] = [];
  for (const sessionId of sessionIds) {
    const event = await buildSessionUpsertedEvent(sessionId);
    if (event) {
      payloads.push(JSON.stringify(event));
    }
  }

  sendToConnectedClients(payloads);
}

/**
 * Announces that one or more execution orchestration tasks changed state so
 * open coordinator task strips and workspace panels refetch lightweight state.
 */
export function broadcastExecutionTasksChanged(coordinatorSessionId: string | null, taskId?: string): void {
  const payload = JSON.stringify({
    kind: 'execution_tasks_changed',
    ...(coordinatorSessionId ? { sessionId: coordinatorSessionId, coordinatorSessionId } : {}),
    ...(taskId ? { taskId } : {}),
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(payload);
    } catch (error) {
      console.error('[Execution] Change notification failed', {
        coordinatorSessionId,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/**
 * Announces that a Bot's state, workbench, or workspace memory Markdown changed
 * (e.g. background consolidation completed or external file edits were observed),
 * so open Bot workbenches and memory panels refetch immediately.
 * Consumed by `server/modules/bots/` via `@/modules/websocket/index.js`.
 */
export function broadcastBotsChanged(botId?: string, reason?: string): void {
  const payload = JSON.stringify({
    kind: 'bots_changed',
    ...(botId ? { botId } : {}),
    ...(reason ? { reason } : {}),
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(payload);
    } catch (error) {
      console.error('[Bots] Change notification failed', {
        botId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/** @internal Exported for the broadcast tests, which assert the payload shape directly. */
export { buildSessionUpsertedEvent };
