export { WS_OPEN_STATE, connectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
// broadcastSessionRemoved: used by the providers module's auto-archive runner
// and single-session archive/delete service to announce rows leaving the
// active sidebar list.
// broadcastQueuedMessageDispatched: used by the scheduled-messages dispatcher
// when it starts a session's queued message.
// broadcastScheduledJobsChanged: used by the scheduled-jobs module so every
// open composer banner and Scheduled tab refetches after any job change.
export {
  broadcastBotsChanged,
  broadcastExecutionTasksChanged,
  broadcastQueuedMessageDispatched,
  broadcastScheduledJobsChanged,
  broadcastSessionRemoved,
  broadcastSessionUpserted,
  broadcastSessionUpsertedBatch,
  broadcastScheduledMessagesChanged,
} from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages, scheduled-jobs, and
// execution modules to run a turn from a timer or callback outbox.
// emitRuntimeFailureFallback: used by the execution module when a dispatched
// engine run settles without its terminal `complete`, so the chat UI still
// sees why the turn ended.
// setExecutionSessionHook: injected by `server/index.ts` so manual sends inside
// worker sessions are tracked by the execution kernel without a reverse import.
// setBotSessionTurnHook: injected by `server/index.ts` so Bot turns acquire
// per-`botId` single-flight locks, build context, and inject session MCP.
// abortDetachedChatTurn: used by the im-channels module to abort an active IM
// run through the gateway so `chatRunRegistry` settles with `client_abort` and
// never aborts an unrelated Web-initiated run.
export {
  abortDetachedChatTurn,
  emitRuntimeFailureFallback,
  runDetachedChatTurn,
  setBotSessionTurnHook,
  setExecutionSessionHook,
  submitInteractiveVoiceTurn,
  validateInteractiveVoiceTurn,
} from './services/chat-websocket.service.js';
export type {
  BotSessionTurnHook,
  BotSessionTurnInput,
  BotSessionTurnPreparation,
  ExecutionSessionLease,
  InteractiveVoiceTurnTarget,
  ProviderRuntimeGateway,
} from './services/chat-websocket.service.js';
