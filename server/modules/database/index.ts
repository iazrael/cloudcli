export { initializeDatabase } from '@/modules/database/init-db.js';
// acquireDatabaseRuntimeLock / DatabaseRuntimeLockError:
// used by server/bootstrap-runtime-lock.ts to enforce single-instance ownership per DATABASE_PATH before any module opens SQLite.
export {
  acquireDatabaseRuntimeLock,
  DatabaseRuntimeLockError,
} from '@/modules/database/runtime-lock.js';
export {
  closeConnection,
  getConnection,
  getDatabasePath,
  isInMemoryDatabasePath,
  onConnectionClosed,
} from '@/modules/database/connection.js';
// hasConnection: lets read paths that run before/without DB init (provider history tests, pre-startup calls) skip their DB lookups instead of spinning up a connection as a side effect.
export { hasConnection } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export type { ArchivedSessionRow } from '@/modules/database/repositories/sessions.db.js';
// sessionTurnFailuresDb: used by the notification orchestrator to persist each session's latest failed-run error, and by history readers to keep reloaded timelines consistent with the pushes the user received.
export { sessionTurnFailuresDb } from '@/modules/database/repositories/session-turn-failures.js';
// sessionWorkDb: used by Providers to record which sessions are working and to show in their history where a server restart cut them off.
export { sessionWorkDb } from '@/modules/database/repositories/session-work.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
// taskContinuationDb: used by Task Continuations module to persist async tasks and transactional outbox continuation events.
export { taskContinuationDb } from '@/modules/database/repositories/task-continuation.repository.js';
// scheduledJobsDb: used by the Scheduled Jobs module to persist recurring jobs and their run history.
export { scheduledJobsDb } from './repositories/scheduled-jobs.db.js';
// executionsDb: used by the Execution module to persist tasks, runs, batches, tombstones, and callback outbox rows.
export { executionsDb, isExecutionTerminalState } from './repositories/executions.db.js';
// botsDb: used by the Bots module to persist project-scoped Bot definitions, L1 working state, and lifecycle transitions.
export { botsDb } from './repositories/bots.db.js';
export type { BotDbUpdate } from './repositories/bots.db.js';
// botTelemetryDb: used by `bot-telemetry.service.ts` to persist local-only daily Bot usage counters.
export { botTelemetryDb } from './repositories/bot-telemetry.db.js';
export type {
  ClaimedScheduledJob,
  ScheduledJobRow,
  ScheduledJobRunRow,
  ScheduledJobRunStatus,
  ScheduledJobRunTrigger,
  ScheduledJobSessionMode,
  ScheduledJobStatus,
  ScheduledJobUpdate,
} from './repositories/scheduled-jobs.db.js';

// Used by voice transport for durable, at-most-once speech turn admission.
export { voiceTurnReceiptsDb } from './repositories/voice-turn-receipts.js';
