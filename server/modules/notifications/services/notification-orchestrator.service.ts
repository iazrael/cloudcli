import webPush from 'web-push';

import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';
import {
  hasConnection,
  notificationPreferencesDb,
  pushSubscriptionsDb,
  sessionTurnFailuresDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { getSessionReplyPreview } from '@/modules/notifications/services/run-notification-content.service.js';

//----------------- NOTIFICATION ORCHESTRATOR TYPES ------------

/** The snapshot `notificationPreferencesDb.getPreferences` resolves for a user. */
type NotificationPreferencesSnapshot = ReturnType<typeof notificationPreferencesDb.getPreferences>;

/** The push payload a channel delivers to the user's devices. */
type NotificationPayload = {
  title: string;
  body: string;
  data: {
    sessionId: string | null;
    code: string;
    provider: string | null;
    sessionName: string | null;
    tag: string;
  };
};

/** One normalized notification event as providers and the gateway create it. */
export type NotificationEvent = {
  provider: string;
  sessionId: string | null;
  kind: 'info' | 'stop' | 'error' | 'action_required';
  code: string;
  meta: Record<string, unknown>;
  severity: 'info' | 'warning' | 'error';
  requiresUserAction: boolean;
  dedupeKey: string | null;
  createdAt: string;
};

/** One delivery channel (web push, desktop relay, outbound webhook) with its preference gate. */
type NotificationChannel = {
  id: string;
  isEnabled: (preferences: NotificationPreferencesSnapshot) => boolean;
  /** Optional per-channel event filter (e.g. suppress user-aborted stops on human-facing push/desktop). */
  acceptsEvent?: (event: NotificationEvent) => boolean;
  /** Webhook 等自带开关的通道：去重窗口不适用于它们（接收方按事件 id 去重）。 */
  bypassesDedupe?: boolean;
  send: (input: { userId: string | number; event: NotificationEvent; payload: NotificationPayload }) => unknown;
};

/**
 * The event shape the payload builder accepts: a full event, or the partial
 * records tests and internal callers construct.
 */
type NotificationEventInput = Omit<NotificationEvent, 'severity' | 'requiresUserAction' | 'dedupeKey' | 'createdAt'>
  & Partial<Pick<NotificationEvent, 'severity' | 'requiresUserAction' | 'dedupeKey' | 'createdAt'>>;

/** Who a notification is for. Callers pass the runtime writer's user id, so numbers happen. */
type NotificationTarget = {
  userId?: string | number | null;
  provider: string;
  sessionId?: string | null;
  sessionName?: string | null;
};

//----------------- DEDUPE AND PREFERENCE MAPS ------------

const KIND_TO_PREF_KEY: Partial<Record<string, keyof NotificationPreferencesSnapshot['events']>> = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  antigravity: 'Antigravity',
  zcode: 'ZCode',
  opencode: 'OpenCode',
  system: 'System'
};

const recentEventKeys = new Map<string, number>();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(
  preferences: NotificationPreferencesSnapshot | null | undefined,
  event: NotificationEventInput,
): boolean {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

function isDuplicate(event: NotificationEventInput): boolean {
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

//----------------- EVENT AND PAYLOAD BUILDING ------------

/** Used by provider runtimes and Settings to create normalized notification events. */
export function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false
}: {
  provider: string;
  sessionId?: string | null;
  kind?: NotificationEvent['kind'];
  code?: string;
  meta?: Record<string, unknown>;
  severity?: NotificationEvent['severity'];
  dedupeKey?: string | null;
  requiresUserAction?: boolean;
}): NotificationEvent {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName: unknown): string | null {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

//----------------- SESSION RESOLUTION ------------

function rowMatchesProvider(
  row: NonNullable<ReturnType<typeof sessionsDb.getSessionById>> | null,
  provider: string,
): row is NonNullable<ReturnType<typeof sessionsDb.getSessionById>> {
  return row !== null && (!provider || row.provider === provider);
}

function resolveSessionRow(
  sessionId: string,
  provider: string,
): NonNullable<ReturnType<typeof sessionsDb.getSessionById>> | null {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession<T extends NotificationEventInput>(event: T): T {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event: NotificationEventInput): string | null {
  // Prefer the database title over event.meta.sessionName because callers
  // snapshot sessionSummary when a turn starts, which goes stale after a rename
  // or automatic title update during the run.
  if (event.sessionId && event.provider && event.provider !== 'system') {
    const storedSessionName = normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
    if (storedSessionName) {
      return storedSessionName;
    }
  }

  return normalizeSessionName(event.meta?.sessionName);
}

/** Final-body cap for reply snippets: roughly what an iOS lock screen shows. */
const MAX_PAYLOAD_PREVIEW_LENGTH = 160;

/**
 * Collapses a remembered reply snippet into a one-line push body, or null
 * when there is nothing usable to show.
 */
function formatReplyPreview(preview: string | null): string | null {
  if (!preview) {
    return null;
  }
  const collapsed = preview.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return null;
  }
  return collapsed.length > MAX_PAYLOAD_PREVIEW_LENGTH
    ? `${collapsed.slice(0, MAX_PAYLOAD_PREVIEW_LENGTH)}…`
    : collapsed;
}

/**
 * Builds the "run stopped" body from the session's remembered reply: a
 * completed push carries the reply itself — "completed" alone told the user
 * nothing the timeline wouldn't — and an aborted one says so. Null when the
 * run produced no assistant text (pure tool runs), which falls back to the
 * legacy stop-reason word.
 */
function buildRunStoppedBody(event: NotificationEventInput): string | null {
  const preview = formatReplyPreview(getSessionReplyPreview(event.sessionId));
  if (!preview) {
    return null;
  }
  return event.meta?.stopReason === 'aborted' ? `Stopped — ${preview}` : preview;
}

/**
 * Builds the "a question waits" body from the asking row's question titles:
 * one question pushes its title alone, several push the first with the rest
 * counted. Titles go through the reply-preview cap — a model-written title is
 * unbounded text, and an oversized push payload fails wholesale at the web-push
 * protocol limit. Null when the meta carries no usable titles (tests,
 * hand-built events), which falls back to the generic wording in CODE_MAP.
 */
function buildAsyncQuestionBody(event: NotificationEventInput): string | null {
  const questions = Array.isArray(event.meta?.questions) ? event.meta.questions as Array<{ title?: unknown }> : [];
  const titles = questions
    .map((question) => (typeof question?.title === 'string' ? formatReplyPreview(question.title) ?? '' : ''))
    .filter(Boolean);
  if (titles.length === 0) {
    return null;
  }
  return titles.length === 1 ? titles[0] : `${titles[0]} (+${titles.length - 1} more)`;
}

/**
 * Shortens deep absolute file paths so the filename and parent directory stay
 * readable on narrow lock screens instead of being truncated mid-prefix.
 */
function shortenPermissionPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 3) {
    return normalized;
  }
  return `…/${segments.slice(-2).join('/')}`;
}

function readNonEmptyStringField(record: Record<string, unknown> | null, keys: string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/**
 * Builds a concise, provider-prefix-free body for a `permission.required` push
 * from the tool name and its input. Only the short formatted string leaves the
 * server — raw `toolInput` is never serialized into the push payload.
 */
function buildPermissionRequiredBody(event: NotificationEventInput): string {
  const rawToolName = typeof event.meta?.toolName === 'string' ? event.meta.toolName.trim() : '';
  const toolInput = event.meta?.toolInput && typeof event.meta.toolInput === 'object' && !Array.isArray(event.meta.toolInput)
    ? event.meta.toolInput as Record<string, unknown>
    : null;
  const lower = rawToolName.toLowerCase();

  const command = readNonEmptyStringField(toolInput, ['command', 'cmd']);
  if (command || ['bash', 'shell', 'command', 'execute_command', 'run_command', 'terminal'].includes(lower)) {
    const preview = command ? formatReplyPreview(command) : null;
    return preview ? `请求执行：${preview}` : '请求执行命令';
  }

  if (['edit', 'multiedit', 'write', 'notebookedit', 'apply_patch', 'str_replace', 'delete_file'].includes(lower)) {
    const file = readNonEmptyStringField(toolInput, ['file_path', 'filePath', 'path', 'target_file', 'notebook_path']);
    const verb = lower === 'delete_file' ? '请求删除' : lower === 'write' ? '请求写入' : '请求编辑';
    const preview = file ? formatReplyPreview(shortenPermissionPath(file)) : null;
    return preview ? `${verb}：${preview}` : `${verb}文件`;
  }

  if (['read', 'glob', 'grep', 'ls', 'list_dir'].includes(lower)) {
    const target = readNonEmptyStringField(toolInput, ['file_path', 'filePath', 'path', 'pattern', 'query']);
    const preview = target ? formatReplyPreview(shortenPermissionPath(target)) : null;
    return preview ? `请求读取：${preview}` : '请求读取文件';
  }

  if (['webfetch', 'websearch', 'web_search', 'fetch'].includes(lower)) {
    const target = readNonEmptyStringField(toolInput, ['url', 'query']);
    const preview = target ? formatReplyPreview(target) : null;
    return preview ? `请求访问：${preview}` : '请求联网访问';
  }

  if (lower === 'exitplanmode') {
    return '计划已就绪，请确认执行';
  }

  if (lower === 'askuserquestion') {
    const questions = Array.isArray(toolInput?.questions) ? toolInput.questions as Array<{ question?: unknown; header?: unknown }> : [];
    const firstQuestion = questions
      .map((item) => readNonEmptyStringField(item && typeof item === 'object' ? item as Record<string, unknown> : null, ['question', 'header']))
      .find(Boolean);
    const preview = firstQuestion ? formatReplyPreview(firstQuestion) : null;
    return preview ? `等待确认：${preview}` : '有待确认的问题';
  }

  const displayName = rawToolName.startsWith('mcp__')
    ? (rawToolName.split('__').slice(2).join('__') || rawToolName)
    : rawToolName;
  const fallbackTarget = readNonEmptyStringField(toolInput, ['file_path', 'filePath', 'path', 'url', 'query', 'prompt', 'description']);
  const fallbackPreview = fallbackTarget ? formatReplyPreview(fallbackTarget) : null;
  if (displayName && fallbackPreview) {
    return `请求调用 ${displayName}：${fallbackPreview}`;
  }
  if (displayName) {
    return `请求授权：${displayName}`;
  }
  return '有工具等待你的授权';
}

/** Used by notification tests and delivery workflows to create channel payloads. */
export function buildNotificationPayload(event: NotificationEventInput): NotificationPayload {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP: Record<string, string> = {
    'permission.required': buildPermissionRequiredBody(normalizedEvent),
    'question.asked': buildAsyncQuestionBody(normalizedEvent) ?? 'Action Required: A question needs your answer',
    'run.stopped': (normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped') as string,
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error
      ? `Run Failed: ${String(normalizedEvent.meta.error)}`
      : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message
      ? String(normalizedEvent.meta.message)
      : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  // A reply-carrying stop or permission summary is the full body: the action
  // snippet speaks for itself without an engine-name prefix.
  const directBody = normalizedEvent.code === 'run.stopped'
    ? buildRunStoppedBody(normalizedEvent)
    : normalizedEvent.code === 'permission.required'
      ? CODE_MAP['permission.required']
      : null;
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'CloudCLI',
    body: directBody ?? `${providerLabel}: ${message}`,
    data: {
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

//----------------- DELIVERY ------------

// A push endpoint URL embeds the device's push token, so logs name only its host.
function describePushService(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown push service';
  }
}

const MAX_LOGGED_PUSH_RESPONSE_LENGTH = 200;

// Push services explain rejections in the response body (e.g. Apple's BadJwtToken).
// Strip endpoint echoes, control chars, and format chars so logs stay single-line and token-free.
function describePushFailure(reason: unknown, endpoint: string): string {
  const statusCode = (reason as { statusCode?: unknown } | undefined)?.statusCode;
  const body = (reason as { body?: unknown } | undefined)?.body;
  const detail = statusCode
    ? `HTTP ${String(statusCode)} ${typeof body === 'string' ? body : ''}`
    : normalizeErrorMessage(reason);
  const redactedDetail = endpoint ? detail.split(endpoint).join('<endpoint>') : detail;
  const flattenedDetail = redactedDetail.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return Array.from(flattenedDetail.slice(0, 2 * MAX_LOGGED_PUSH_RESPONSE_LENGTH))
    .slice(0, MAX_LOGGED_PUSH_RESPONSE_LENGTH)
    .join('');
}

// web-push sets no timeout of its own, so an unresponsive endpoint would stall the batch.
const WEB_PUSH_REQUEST_TIMEOUT_MS = 30000;

function sendWebPushPayload(userId: string | number, payload: NotificationPayload): Promise<{ attempted: number; sent: number } | void> {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(payload);
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload,
        { timeout: WEB_PUSH_REQUEST_TIMEOUT_MS }
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const { endpoint } = subscriptions[index];
        const statusCode = (result.reason as { statusCode?: unknown } | undefined)?.statusCode;
        // 404/410: the push service no longer knows this subscription, so forget it quietly.
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(endpoint);
          return;
        }
        console.warn(
          `[WebPush] Delivery to ${describePushService(endpoint)} failed for user ${userId}: ${describePushFailure(result.reason, endpoint)}`
        );
      }
    });
    return { attempted: results.length, sent: results.filter(r => r.status === 'fulfilled').length };
  });
}

/**
 * Delivers an autonomous Bot workbench agenda notification through the user's
 * enabled Desktop / Web Push interactive channels.
 * Consumed by `server/modules/bots/bot-agenda.service.ts` via `notifications/index.ts`.
 */
export async function deliverAgendaNotice(userId: number, summary?: string) {
  const cleanSummary = typeof summary === 'string' && summary.trim()
    ? summary.trim().slice(0, 180)
    : 'Bot 工作台有待拍板或新进展，请查看对话或工作台';
  const event = createNotificationEvent({
    provider: 'bot',
    code: 'agent.notification',
    meta: { message: cleanSummary },
  });
  const preferences = notificationPreferencesDb.getPreferences(userId);
  if (!isNotificationEventEnabled(preferences, event)) return 'local';
  const payload = buildNotificationPayload(event);
  const desktop = preferences?.channels?.desktop ? sendDesktopNotificationToClients(userId, payload) : null;
  const push = preferences?.channels?.webPush ? await sendWebPushPayload(userId, payload) : null;
  if (desktop?.sent || push?.sent) return 'accepted';
  return desktop?.attempted || push?.attempted ? 'failed' : 'local';
}

function isUserAbortedStop(event: NotificationEvent): boolean {
  return event.code === 'run.stopped' && event.meta?.stopReason === 'aborted';
}

const notificationChannels: NotificationChannel[] = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences?.channels?.webPush),
    acceptsEvent: (event) => !isUserAbortedStop(event),
    send: ({ userId, payload }) => sendWebPushPayload(userId, payload)
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences?.channels?.desktop),
    acceptsEvent: (event) => !isUserAbortedStop(event),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload)
  },
  {
    id: 'webhook',
    // Gated by the webhook endpoint row's own `enabled` flag instead of
    // preferences.channels, which the Settings client rewrites with only its
    // known keys. The channel sends run lifecycle events only.
    isEnabled: () => true,
    bypassesDedupe: true,
    send: ({ userId, event }) => {
      if (typeof userId !== 'number') {
        return null;
      }
      return webhookNotificationsService.sendForEvent({ userId, event });
    }
  }
];

/** Used by provider runtimes and the chat gateway to deliver events through enabled channels. */
export function notifyUserIfEnabled({
  userId,
  event
}: {
  userId?: string | number | null;
  event: NotificationEvent;
}): void {
  if (!userId || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  const preferences = notificationPreferencesDb.getPreferences(userId);
  if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
    return;
  }
  const duplicate = isDuplicate(normalizedEvent);

  const payload = buildNotificationPayload(normalizedEvent);
  for (const channel of notificationChannels) {
    if (duplicate && !channel.bypassesDedupe) {
      continue;
    }
    if (channel.acceptsEvent && !channel.acceptsEvent(normalizedEvent)) {
      continue;
    }
    if (!channel.isEnabled(preferences)) {
      continue;
    }
    Promise.resolve(channel.send({ userId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

//----------------- RUN OUTCOMES ------------

/** Used by provider runtimes to report stopped or completed agent runs. */
export function notifyRunStopped({
  userId,
  provider,
  sessionId = null,
  stopReason = 'completed',
  sessionName = null
}: NotificationTarget & { stopReason?: string }): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`
    })
  });
}

/**
 * Tells the user a tool or question is waiting for their answer. One place
 * serves every engine: the chat gateway calls it for any approval card a
 * provider raises, so an engine cannot forget to.
 */
export function notifyPermissionRequired({
  userId,
  provider,
  sessionId = null,
  toolName = null,
  toolInput = null,
  requestId,
  sessionName = null
}: NotificationTarget & {
  toolName?: string | null;
  toolInput?: unknown;
  requestId: string;
}): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName, toolInput, sessionName },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `${provider}:permission:${sessionId || 'none'}:${requestId}`
    })
  });
}

/**
 * Tells the user a question the engine asked mid-turn without stopping for the
 * answer (Codex's `request_user_input_async`) is waiting on the page. The turn
 * keeps running, so unlike an approval card nothing else will push for it:
 * without this the question reaches an offline user only when the whole run
 * stops. One call per asking row, whatever the number of questions on it; the
 * row's id in the dedupe key collapses a re-sent row inside the dedupe window.
 *
 * Used by the chat gateway writer, which sees every engine's rows — a future
 * engine carrying the same `asyncQuestions` field is notified with no wiring
 * of its own.
 */
export function notifyAsyncQuestion({
  userId,
  provider,
  sessionId = null,
  rowId,
  questions,
  sessionName = null
}: NotificationTarget & {
  rowId: string;
  questions: Array<{ id: string; title: string }>;
}): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: 'question.asked',
      meta: { rowId, questions, sessionName },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `${provider}:async_question:${sessionId || 'none'}:${rowId}`
    })
  });
}

/**
 * Reports background work that finished after its turn had already completed.
 *
 * Uses the `stop` kind so it rides the existing "run stopped" preference rather
 * than needing a new opt-in that would default to off. No explicit dedupeKey, so
 * the default composite key collapses repeats inside the dedupe window.
 *
 * Used by provider runtimes to report background work that finished after its
 * turn ended.
 */
export function notifyBackgroundWorkCompleted({
  userId,
  provider,
  sessionId = null,
  sessionName = null
}: NotificationTarget): void {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info'
    })
  });
}

/** Used by provider runtimes to report failed agent runs. */
export function notifyRunFailed({
  userId,
  provider,
  sessionId = null,
  error,
  sessionName = null
}: NotificationTarget & { error: unknown }): void {
  const errorMessage = normalizeErrorMessage(error);

  // The final failure text is data, not a notification: engine transcripts
  // rarely keep it (antigravity keeps only per-attempt rows), so record it
  // here — keyed by the app session id, regardless of the push preference
  // switches — for history readers to overlay onto reloaded timelines. Only
  // an id that resolves to a real session row is stored (either id space);
  // anything else would be a row no reader can address. A missing DB (tests,
  // pre-init paths) or a storage error never blocks the push itself.
  if (hasConnection()) {
    try {
      const appSessionId = sessionId ? resolveSessionRow(sessionId, provider)?.session_id : null;
      if (appSessionId) {
        sessionTurnFailuresDb.recordTurnFailure({
          sessionId: appSessionId,
          provider,
          errorText: errorMessage,
          failedAt: new Date().toISOString(),
        });
      }
    } catch (storageError) {
      console.error('Failed to persist the session turn failure:', storageError);
    }
  }

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
    })
  });
}
