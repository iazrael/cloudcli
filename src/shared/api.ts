import type {
  PathExistenceRequest,
  ScheduledJobCreatePayload,
  ScheduledJobUpdatePayload,
  SignedMediaRequest,
  UpdateBotAutomationSettingsPayload,
} from '@/shared/types';
import {
  expireAuthSession,
  getStoredAuthToken,
  storeRefreshedAuthToken,
} from '@/shared/authToken';
import { collectStoredOutputAssets, IS_PLATFORM } from '@/shared/utils';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';

export { expireAuthSession, isAuthTokenExpired, TOKEN_EXPIRY_SKEW_MS } from '@/shared/authToken';

type ApiEnvelope<T> = {
  success?: boolean;
  data?: T;
  error?: { message?: string };
};

/** Settings uses this to unwrap Bot API responses and report server errors. */
export async function readApiPayload<T>(response: Response, fallbackMessage: string): Promise<T> {
  let payload: ApiEnvelope<T> | null;
  try {
    payload = await response.json();
  } catch (cause) {
    throw Object.assign(new Error(fallbackMessage), { cause });
  }
  if (!response.ok || !payload || payload.success === false || !payload.data) {
    throw new Error(payload?.error?.message || fallbackMessage);
  }
  return payload.data;
}

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  const token = getStoredAuthToken();

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    ...options,
    // Every response here can carry X-Refreshed-Token or X-Auth-Error, and a
    // served-from-cache response replays the headers it was stored with. Those
    // headers describe one moment in one session, so they must never be reused:
    // a stale X-Refreshed-Token overwrote the current token with an expired one
    // on every start, which then got discarded as expired.
    cache: 'no-store',
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeRefreshedAuthToken(refreshedToken);
    }
    // Belt and braces for any path that still reaches a cached response: only a
    // real rejection ends the session. Note that a revalidated response surfaces
    // its stored status (typically 200), not the 304 from the wire, so the
    // header alone says nothing about the current request.
    if (response.status === 401 && response.headers.get('X-Auth-Error')) {
      expireAuthSession();
    }
    return response;
  });
};

/**
 * `authenticatedFetch` for uploads that report progress, which fetch cannot do.
 * It keeps fetch's contract so callers need no second code path: HTTP failures
 * resolve as a Response, a network failure rejects with TypeError, and an abort
 * rejects with AbortError. Progress is a whole percent capped at 99, because
 * sending the last byte does not mean the server has stored the file.
 */
export const authenticatedUpload = (
  url: string,
  options: ApiRequestOptions = {},
  onProgress?: (progress: number) => void,
): Promise<Response> => new Promise((resolve, reject) => {
  const { method = 'POST', headers = {}, body, signal } = options;
  if (signal?.aborted) {
    reject(new DOMException('Aborted', 'AbortError'));
    return;
  }

  const xhr = new XMLHttpRequest();
  xhr.open(method, url);
  const token = getStoredAuthToken();
  if (!IS_PLATFORM && token) {
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
  }
  Object.entries(headers).forEach(([name, value]) => xhr.setRequestHeader(name, value));

  const abort = () => xhr.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const settle = () => signal?.removeEventListener('abort', abort);

  xhr.upload.onprogress = (event) => {
    if (event.lengthComputable) onProgress?.(Math.min(99, Math.round((event.loaded / event.total) * 100)));
  };
  xhr.onload = () => {
    settle();
    const refreshedToken = xhr.getResponseHeader('X-Refreshed-Token');
    if (refreshedToken) {
      storeRefreshedAuthToken(refreshedToken);
    }
    if (xhr.status === 401 && xhr.getResponseHeader('X-Auth-Error')) {
      expireAuthSession();
    }
    resolve(new Response(xhr.responseText || null, { status: xhr.status, statusText: xhr.statusText }));
  };
  xhr.onerror = () => {
    settle();
    reject(new TypeError('Failed to fetch'));
  };
  xhr.onabort = () => {
    settle();
    reject(new DOMException('Aborted', 'AbortError'));
  };
  xhr.send(body as XMLHttpRequestBodyInit | null | undefined);
});

/** Chat uses one upload identity across retries so a lost response cannot duplicate stored files. */
export const uploadChatAttachments = (
  body: FormData,
  requestId: string,
  fetchFn: typeof authenticatedFetch = authenticatedFetch,
): Promise<Response> => fetchFn('/api/assets/files', {
  method: 'POST',
  headers: { 'X-Upload-Request-Id': requestId },
  body,
});

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export async function readApiJson<T>(response: Response): Promise<T> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    const fallbackMessage = response.statusText || `Request failed (${response.status})`;
    throw new ApiRequestError(fallbackMessage, {
      status: response.status,
    });
  }
  const envelope = isRecord(data) ? data : {};
  if (!response.ok || envelope.success === false) {
    const raw = envelope.error ?? envelope.details;
    const payload: Record<string, unknown> = isRecord(raw) ? raw : {};
    const text = (value: unknown): string => (typeof value === 'string' ? value : '');
    const message = text(raw) || text(payload.message) || text(envelope.details) ||
      `Request failed (${response.status})`;
    throw new ApiRequestError(message, {
      code: text(payload.code) || undefined,
      details: payload.details ?? envelope.details,
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Picks the server's human-readable message out of a failed response body, or
 * null when it carries none. Accepts the legacy string envelope
 * (`error: 'message'`), the structured AppError envelope
 * (`error: { code, message, details }`) and a top-level `message`.
 *
 * The non-throwing counterpart of readApiJson, used by the auth and onboarding
 * screens because they show their own localized message when the server gives
 * none, and by the plugins context for failed plugin list, install, update,
 * uninstall and toggle calls, which all answer with the structured envelope.
 */
export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  // The body is unchecked JSON: anything but a non-blank string is skipped, as
  // an object rendered as a React child throws and unmounts the screen.
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0 }: { limit?: number | null; offset?: number } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  return limit === null || limit === undefined
    ? base
    : `${base}${query({ limit, offset: offset ?? 0 })}`;
};

const fileContentPath = (projectId: string, filePath: string) =>
  `/api/file-tree/projects/${projectId}/files/content${query({ path: filePath })}`;

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  `/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`;

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

export const api = {
  // Auth endpoints (no token required)
  auth: {
    status: () => fetch('/api/auth/status'),
    login: (username: string, password: string) => fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    register: (username: string, password: string) => fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    refresh: () => post('/api/auth/refresh'),
    user: () => get('/api/auth/user'),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: () => get('/api/projects'),
  archivedProjects: () => get('/api/projects/archived'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown) => post('/api/projects/create-project', projectData),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  // A clone is two requests: the details (GitHub token included) go in this
  // POST body, and the returned `cloneId` is all the progress stream's URL
  // carries — URLs land in access logs, proxy logs and browser history.
  startProjectClone: (cloneRequest: {
    path: string;
    githubUrl: string;
    githubTokenId: number | null;
    newGithubToken: string | null;
  }) => post('/api/projects/clone', cloneRequest),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: ({ cloneId }: { cloneId: string }) =>
    `/api/projects/clone-progress${query({ cloneId, token: getStoredAuthToken() })}`,
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  getArchivedSessions: () => get('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  runningSessions: () => get('/api/providers/sessions/running'),
  pinnedSessions: (options: ApiRequestOptions = {}) => get('/api/providers/sessions/pinned', options),
  setSessionPinned: (sessionId: string, isPinned: boolean, options: ApiRequestOptions = {}) =>
    put(`/api/providers/sessions/${encodeURIComponent(sessionId)}/pin`, { isPinned }, options),
  recentConversations: ({ limit = 40, offset = 0 }: { limit?: number; offset?: number } = {}) =>
    get(`/api/providers/sessions/recent${query({ limit, offset })}`),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  // Starts the session's next message on a fresh context. Its history stays
  // visible; `cleared` is false when there was no context to clear.
  clearSessionContext: (sessionId: string) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/clear-context`),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  pinSession: (sessionId: string, isPinned: boolean) =>
    put(`/api/providers/sessions/${encodeURIComponent(sessionId)}/pin`, { isPinned }),
  // What one agent of a workflow run did, read from its transcript on demand
  // when its row in the workflow card is opened.
  workflowAgentActivity: (sessionId: string, runId: string, agentId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/workflows/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`),

  // Scheduled messages: send a message to a session at a future time.
  scheduledMessages: {
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
  },

  // Scheduled jobs: prompts the server fires on a schedule — recurring on a
  // cron expression, or a one-off at runAt — into a bound session or a fresh
  // one per run.
  scheduledJobs: {
    list: (filter: { projectPath?: string; sessionId?: string; botId?: string } = {}) =>
      get(`/api/scheduled-jobs${query({ projectPath: filter.projectPath, sessionId: filter.sessionId, botId: filter.botId })}`),
    create: (body: ScheduledJobCreatePayload) => post('/api/scheduled-jobs', body),
    update: (id: string, body: ScheduledJobUpdatePayload) => patch(`/api/scheduled-jobs/${encodeURIComponent(id)}`, body),
    remove: (id: string) => del(`/api/scheduled-jobs/${encodeURIComponent(id)}`),
    runNow: (id: string) => post(`/api/scheduled-jobs/${encodeURIComponent(id)}/run`),
    runs: (id: string) => get(`/api/scheduled-jobs/${encodeURIComponent(id)}/runs`),
    // Global feature switch: enables the agent-facing MCP bridge, the
    // workspace tab, and the dispatcher.
    settings: () => get('/api/scheduled-jobs/settings'),
    saveSettings: (settings: unknown) => put('/api/scheduled-jobs/settings', settings),
    status: () => get('/api/scheduled-jobs/status'),
    syncMcp: () => post('/api/scheduled-jobs/mcp/sync'),
  },

  // Multi-instance Bots control plane, read-only workbench agenda & per-Bot memory ledger (`/api/bots`)
  bots: {
    getAgenda: (
      botId: string,
      options: { markRead?: boolean } & ApiRequestOptions = {},
    ) => {
      const { markRead, ...reqOptions } = options;
      return get(
        `/api/bots/${encodeURIComponent(botId)}/agenda${query({
          markRead: markRead ? 'true' : undefined,
        })}`,
        reqOptions,
      );
    },
    updateAgendaSettings: (botId: string, body: { enabled: boolean; timezone?: string }) =>
      put(`/api/bots/${encodeURIComponent(botId)}/agenda/settings`, body),
    list: (filter: { projectPath?: string; includeArchived?: boolean } = {}, options: ApiRequestOptions = {}) =>
      get(
        `/api/bots${query({
          projectPath: filter.projectPath,
          includeArchived: filter.includeArchived ? 'true' : undefined,
        })}`,
        options,
      ),
    get: (botId: string, options: ApiRequestOptions = {}) =>
      get(`/api/bots/${encodeURIComponent(botId)}`, options),
    create: (body: Record<string, unknown>) =>
      post('/api/bots', body),
    update: (botId: string, body: Record<string, unknown>) =>
      put(`/api/bots/${encodeURIComponent(botId)}`, body),
    patchWorkingState: (botId: string, body: Record<string, unknown>) =>
      patch(`/api/bots/${encodeURIComponent(botId)}/working-state`, body),
    resume: (botId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/resume`),
    archive: (botId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/archive`),
    delete: (botId: string, options: { cleanWorkspaceMeta?: boolean } = {}) =>
      del(
        `/api/bots/${encodeURIComponent(botId)}${query({
          cleanWorkspaceMeta: options.cleanWorkspaceMeta ? 'true' : undefined,
        })}`,
      ),
    openSession: (botId: string, body: { reuseLatest?: boolean; initialMessage?: string } = {}) =>
      post(`/api/bots/${encodeURIComponent(botId)}/sessions`, body),
    listMemory: (
      botId: string,
      filter: {
        query?: string;
        tier?: string;
        category?: string;
        includeInvalidated?: boolean;
        limit?: number;
        offset?: number;
      } = {},
      options: ApiRequestOptions = {},
    ) =>
      get(
        `/api/bots/${encodeURIComponent(botId)}/memory${query({
          query: filter.query,
          tier: filter.tier,
          category: filter.category,
          includeInvalidated: filter.includeInvalidated ? 'true' : undefined,
          limit: filter.limit,
          offset: filter.offset,
        })}`,
        options,
      ),
    listMemoryCandidates: (botId: string, options: ApiRequestOptions = {}) =>
      get(`/api/bots/${encodeURIComponent(botId)}/memory/candidates`, options),
    promoteMemoryCandidate: (botId: string, candidateId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/candidates/${encodeURIComponent(candidateId)}/promote`, {}),
    dismissMemoryCandidate: (botId: string, candidateId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/candidates/${encodeURIComponent(candidateId)}/dismiss`, {}),
    invalidateMemory: (botId: string, recordId: string, opId?: string) =>
      post(
        `/api/bots/${encodeURIComponent(botId)}/memory/${encodeURIComponent(recordId)}/invalidate`,
        opId ? { opId } : {},
      ),
    undoMemoryOp: (botId: string, opId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/ops/${encodeURIComponent(opId)}/undo`, {}),
    applyDreamProposal: (botId: string, proposalId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/dream/proposal/apply`, { proposalId }),
    dismissDreamProposal: (botId: string, proposalId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/dream/proposal/dismiss`, { proposalId }),
    rebuildMemory: (botId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/rebuild`),
    getEmbeddingSettings: (options: ApiRequestOptions = {}) =>
      get('/api/bots/settings/embedding', options),
    updateEmbeddingSettings: (body: Record<string, unknown>) =>
      put('/api/bots/settings/embedding', body),
    resetEmbeddingSettings: () =>
      del('/api/bots/settings/embedding'),
    testEmbeddingSettings: (body: Record<string, unknown>) =>
      post('/api/bots/settings/embedding/test', body),
    fetchEmbeddingModels: (body: Record<string, unknown>) =>
      post('/api/bots/settings/embedding/models', body),
    getConsolidationSettings: (options: ApiRequestOptions = {}) =>
      get('/api/bots/settings/consolidation', options),
    updateConsolidationSettings: (body: Record<string, unknown>) =>
      put('/api/bots/settings/consolidation', body),
    resetConsolidationSettings: () =>
      del('/api/bots/settings/consolidation'),
    getExternalMemoryStatus: (options: ApiRequestOptions = {}) =>
      get('/api/bots/settings/external-memory', options),
    testExternalMemory: () =>
      post('/api/bots/settings/external-memory/test'),
    getMetrics: (
      params: { days?: 7 | 30 | 90; botId?: string } = {},
      options: ApiRequestOptions = {},
    ) =>
      get(`/api/bots/metrics${query(params)}`, options),
    getAutomationSettings: (botId: string, options: ApiRequestOptions = {}) =>
      get(`/api/bots/${encodeURIComponent(botId)}/automation`, options),
    updateAutomationSettings: (botId: string, body: UpdateBotAutomationSettingsPayload) =>
      put(`/api/bots/${encodeURIComponent(botId)}/automation`, body),
    listActivity: (
      botId: string,
      params: { type?: string; limit?: number; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) =>
      get(`/api/bots/${encodeURIComponent(botId)}/activity${query(params)}`, options),
    runDream: (botId: string) =>
      post(`/api/bots/${encodeURIComponent(botId)}/memory/dream`),
    listKnowledgeNotes: (botId: string, options: ApiRequestOptions = {}) =>
      get(`/api/bots/${encodeURIComponent(botId)}/knowledge`, options),
    getKnowledgeNote: (botId: string, slug: string, options: ApiRequestOptions = {}) =>
      get(`/api/bots/${encodeURIComponent(botId)}/knowledge/${encodeURIComponent(slug)}`, options),
  },

  // Bot IM Channels management (`/api/im-channels`)
  imChannels: {
    startWeixin: (botId: string, connectionId?: string) =>
      post(`/api/im-channels/bots/${encodeURIComponent(botId)}/weixin/login`, { connectionId }),
    pollWeixin: (botId: string, id: string) =>
      get(`/api/im-channels/bots/${encodeURIComponent(botId)}/weixin/login/${encodeURIComponent(id)}`),
    submitWeixinPin: (botId: string, id: string, pin: string) =>
      post(`/api/im-channels/bots/${encodeURIComponent(botId)}/weixin/login/${encodeURIComponent(id)}/pin`, { pin }),
    cancelWeixin: (botId: string, id: string) =>
      del(`/api/im-channels/bots/${encodeURIComponent(botId)}/weixin/login/${encodeURIComponent(id)}`),
    commitWeixin: (botId: string, id: string) =>
      post(`/api/im-channels/bots/${encodeURIComponent(botId)}/weixin/login/${encodeURIComponent(id)}/commit`),
    health: (
      params: { includeMetrics?: 0 | 1 } = {},
      options: ApiRequestOptions = {},
    ) =>
      get(`/api/im-channels/health${query(params)}`, options),
    listByBot: (botId: string, options: ApiRequestOptions = {}) =>
      get(`/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, options),
    create: (botId: string, body: Record<string, unknown>) =>
      post(`/api/im-channels/bots/${encodeURIComponent(botId)}/connections`, body),
    update: (connectionId: string, body: Record<string, unknown>) =>
      patch(`/api/im-channels/connections/${encodeURIComponent(connectionId)}`, body),
    delete: (connectionId: string) =>
      del(`/api/im-channels/connections/${encodeURIComponent(connectionId)}`),
    testConnection: (connectionId: string) =>
      post(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/test`),
    testDraft: (body: Record<string, unknown>) =>
      post('/api/im-channels/test-draft', body),
    listBindings: (connectionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/bindings`, options),
    createBinding: (connectionId: string, body: Record<string, unknown>) =>
      post(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/bindings`, body),
    deleteBinding: (connectionId: string, bindingId: string) =>
      del(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/bindings/${encodeURIComponent(bindingId)}`),
    listConversations: (connectionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/conversations`, options),
    resetConversation: (connectionId: string, conversationId: string) =>
      post(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/conversations/${encodeURIComponent(conversationId)}/reset`),
    listInbox: (connectionId: string, limit = 30, options: ApiRequestOptions = {}) =>
      get(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/inbox${query({ limit })}`, options),
    listIssues: (connectionId: string, limit = 30, options: ApiRequestOptions = {}) =>
      get(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/issues${query({ limit })}`, options),
    acknowledgeInboxIssue: (connectionId: string, inboxId: string) =>
      post(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/inbox/${encodeURIComponent(inboxId)}/acknowledge`),
    acknowledgeOutboxIssue: (connectionId: string, outboxId: string) =>
      post(`/api/im-channels/connections/${encodeURIComponent(connectionId)}/outbox/${encodeURIComponent(outboxId)}/acknowledge`),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(`/api/file-tree/projects/${projectId}/file${query({ filePath })}`, options),
  // Size-only probe feeding the large-file open confirmation; the answer never
  // carries contents, so chat file links can ask before the editor loads.
  fileStat: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(`/api/file-tree/projects/${projectId}/stat${query({ filePath })}`, options),
  // Raw bytes for a workspace file. The endpoint requires the auth header, so
  // media call sites fetch a blob through here instead of using a bare `src`.
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(fileContentPath(projectId, filePath), options),
  saveFile: (projectId: string, filePath: string, content: string) =>
    put(`/api/file-tree/projects/${projectId}/file`, { filePath, content }),
  // Lists project directories one level deep, up to 50 per call; '' is the
  // project root, other paths are relative to it or absolute inside it.
  // showHidden lifts the server's ignore filtering for this batch (VCS
  // metadata directories stay hidden); the File Tree's toggle passes it.
  listDirectories: (projectId: string, paths: string[], options: ApiRequestOptions = {}, showHidden = false) =>
    post(`/api/file-tree/projects/${projectId}/directories`, { paths, showHidden }, options),
  // Searches the project's files by name and path on the server (best name
  // matches first); type 'any' also returns matching folders. Answers with a
  // `FileTreeSearchResponse`.
  searchFiles: (
    projectId: string,
    { query: searchQuery, limit, type }: { query: string; limit: number; type: 'file' | 'any' },
    options: ApiRequestOptions = {},
  ) => get(`/api/file-tree/projects/${projectId}/files/search${query({ q: searchQuery, limit, type })}`, options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`,

  // Per-file size cap (server-configurable) and per-request file count the upload endpoint enforces.
  fileUploadLimits: () => get('/api/file-tree/upload-limits'),

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null) =>
    get(`/api/file-tree/browse-filesystem${query({ path: dirPath })}`),

  createFolder: (folderPath: string) => post('/api/file-tree/create-folder', { path: folderPath }),

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/status${query({ project: projectId })}`, options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/diff${query({ project: projectId, file: filePath })}`, options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string) =>
      get(`/api/git/file-with-diff${query({ project: projectId, file: filePath })}`),
    branches: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branches${query({ project: projectId })}`, options),
    branchDiff: (projectId: string, base: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branch-diff${query({ project: projectId, base })}`, options),
    // `oldPath` is the pre-rename path of a renamed file so the server can diff the rename itself.
    branchDiffFile: (
      projectId: string,
      base: string,
      filePath: string,
      oldPath?: string,
      options: ApiRequestOptions = {},
    ) => get(`/api/git/branch-diff/file${query({ project: projectId, base, file: filePath, oldPath })}`, options),
    remoteStatus: (projectId: string) =>
      get(`/api/git/remote-status${query({ project: projectId })}`),
    commits: (
      projectId: string,
      { limit, offset }: { limit?: number; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit, offset })}`, options),
    checkout: (projectId: string, branch: string) =>
      post('/api/git/checkout', { project: projectId, branch }),
    createBranch: (projectId: string, branch: string) =>
      post('/api/git/create-branch', { project: projectId, branch }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string) =>
      post('/api/git/discard', { project: projectId, file }),
    deleteUntracked: (projectId: string, file: string) =>
      post('/api/git/delete-untracked', { project: projectId, file }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string) =>
      post('/api/git/revert-local-commit', { project: projectId }),
    generateCommitMessage: (projectId: string, files: string[], provider: string) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    capabilities: () => get('/api/providers/capabilities'),
    accountDetails: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/details`),
    authStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status`),
    // The installed CLI version, the newest npm release, whether this server
    // can update the CLI and whether it is doing so.
    cliStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/cli`),
    updateCli: (provider: string) =>
      post(`/api/providers/${encodeURIComponent(provider)}/cli/update`),
    dismissSideQuestion: (sessionId: string, sideQuestionId: string) =>
      del(
        `/api/providers/sessions/${encodeURIComponent(sessionId)}/side-questions/${encodeURIComponent(sideQuestionId)}`,
      ),
    respondPermission: (
      requestId: string,
      payload: {
        allow: boolean;
        note?: string;
        requireNote?: boolean;
        message?: string;
        updatedInput?: unknown;
        rememberEntry?: unknown;
      },
    ) => post(`/api/providers/permissions/${encodeURIComponent(requestId)}/respond`, payload),
    approvalNotes: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/approval-notes`),
    claudeSettingsPermissions: () => get('/api/providers/claude/settings-permissions'),

    models: (provider: string) => get(`/api/providers/${provider}/models`),
    createModel: (provider: string, input: unknown) =>
      post(`/api/providers/${provider}/models`, input),
    updateModel: (provider: string, recordId: string | number, input: unknown) =>
      patch(`/api/providers/${provider}/models/${recordId}`, input),
    deleteModel: (provider: string, recordId: string | number) =>
      del(`/api/providers/${provider}/models/${recordId}`),
    setCustomModelsOnly: (provider: string, enabled: boolean) =>
      put(`/api/providers/${provider}/models/custom-only`, { enabled }),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
      // The composer's selection, from the same untyped options a send carries.
      model?: unknown;
      effort?: unknown;
      permissionMode?: unknown;
      clientRequestId?: string;
    }, options?: ApiRequestOptions) => post('/api/providers/sessions', payload, options),
    storageCleanupSettings: () => get('/api/providers/sessions/storage-cleanup/settings'),
    updateStorageCleanupSettings: (input: unknown) =>
      put('/api/providers/sessions/storage-cleanup/settings', input),
    previewStorageCleanup: () => post('/api/providers/sessions/storage-cleanup/preview'),
    runStorageCleanup: (input: { confirmPurge: boolean }) =>
      post('/api/providers/sessions/storage-cleanup/run', input),
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    sessionModels: (provider: string, sessionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/models`, options),
    sessionActiveModel: (provider: string, sessionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, options),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),
    setSessionActivePermissionMode: (provider: string, sessionId: string, permissionMode: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-permission-mode`, {
        permissionMode,
      }),
    projectSelection: (provider: string, workspacePath: string) =>
      get(`/api/providers/${provider}/project-selection${query({ workspacePath })}`),

    mcpServers: (
      provider: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) => get(`/api/providers/${provider}/mcp/servers${query({ scope, workspacePath })}`),
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/mcp/servers`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${provider}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    saveGlobalMcpServer: (payload: unknown) => post('/api/providers/mcp/servers/global', payload),

    skills: (provider: string, { workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query({ workspacePath })}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown) => post('/api/commands/execute', payload),
  },

  // Chat attachments, stored globally under ~/.cloudcli/assets
  assets: {
    /** Explicit HTML/PDF/JSON exports embed authenticated assets for offline use, one request at a time. */
    embedForExport: async (references: string[]): Promise<Record<string, string>> => {
      const result: Record<string, string> = {};
      for (const reference of new Set(references)) {
        if (!collectStoredOutputAssets(reference).includes(reference)) throw new Error('Invalid export asset reference');
        const response = await authenticatedFetch(reference);
        if (!response.ok) throw new Error(`Asset export failed (${response.status})`);
        const blob = await response.blob();
        result[reference] = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Invalid export asset data'));
          reader.onerror = () => reject(reader.error ?? new Error('Asset export read failed'));
          reader.onabort = () => reject(new Error('Asset export cancelled'));
          reader.readAsDataURL(blob);
        });
      }
      return result;
    },
    uploadFiles: (formData: FormData, requestId?: string) =>
      authenticatedFetch('/api/assets/files', {
        method: 'POST',
        headers: requestId ? { 'X-Upload-Request-ID': requestId } : {},
        body: formData,
      }),
    file: (storedName: string) => get(`/api/assets/files/${encodeURIComponent(storedName)}`),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    applyGitConfigGlobal: () => post('/api/user/git-config/apply-global'),
    restoreGitConfigGlobal: () => post('/api/user/git-config/restore-global'),
    onboardingStatus: () => get('/api/user/onboarding-status'),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written.
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch('/api/user/preferences', updates),
    drafts: () => get('/api/user/drafts'),
    saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) =>
      put('/api/user/drafts', { scope, ...draft }),
    appendQueuedMessage: (scope: string, queuedMessage: unknown) =>
      post('/api/user/drafts/queued-message', { scope, queuedMessage }),
    clearQueuedMessage: (scope: string, expectedQueuedMessage: unknown) =>
      del('/api/user/drafts/queued-message', { scope, expectedQueuedMessage }),
    deleteDraft: (scope: string) => del('/api/user/drafts', { scope }),
  },

  // Diagnostics: the server's record of how recent runs ended, folded into the
  // report the settings page exports.
  diagnostics: {
    runs: (limit?: number) =>
      get(`/api/diagnostics/runs${typeof limit === 'number' ? query({ limit }) : ''}`),
    clearRuns: () => del('/api/diagnostics/runs'),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    // Outbound webhook for run lifecycle events. `createSecret` is the only
    // response that ever carries the signing secret.
    notificationWebhook: {
      get: () => get('/api/notifications/webhook'),
      save: (config: { url: string; allowHttp: boolean; enabled: boolean }) =>
        put('/api/notifications/webhook', config),
      remove: () => del('/api/notifications/webhook'),
      createSecret: () => post('/api/notifications/webhook/secret'),
      removeSecret: () => del('/api/notifications/webhook/secret'),
      sendTest: () => post('/api/notifications/webhook/test'),
    },

    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string) => get(`/api/settings/credentials${query({ type })}`),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: () => get('/api/settings/push/vapid-public-key'),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }) =>
        post('/api/settings/push/subscribe', subscription),
      unsubscribe: (endpoint: string) => post('/api/settings/push/unsubscribe', { endpoint }),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: () => get('/api/browser-use/status'),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: () => get('/api/browser-use/sessions'),
    createSession: () => post('/api/browser-use/sessions'),
    screen: (sessionId: string) => get(`/api/browser-use/sessions/${sessionId}/screen`),
    navigate: (sessionId: string, url: string) =>
      post(`/api/browser-use/sessions/${sessionId}/navigate`, { url }),
    nav: (sessionId: string, action: 'back' | 'forward' | 'reload') =>
      post(`/api/browser-use/sessions/${sessionId}/nav`, { action }),
    click: (sessionId: string, x: number, y: number) =>
      post(`/api/browser-use/sessions/${sessionId}/click`, { x, y }),
    scroll: (sessionId: string, deltaX: number, deltaY: number) =>
      post(`/api/browser-use/sessions/${sessionId}/scroll`, { deltaX, deltaY }),
    typeText: (sessionId: string, text: string) =>
      post(`/api/browser-use/sessions/${sessionId}/type`, { text }),
    pressKey: (sessionId: string, key: string) =>
      post(`/api/browser-use/sessions/${sessionId}/key`, { key }),
    setViewport: (sessionId: string, width: number, height: number) =>
      post(`/api/browser-use/sessions/${sessionId}/viewport`, { width, height }),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${sessionId}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${sessionId}`),
    installRuntime: () => post('/api/browser-use/runtime/install'),
  },

  localProxy: {
    // Mints the single-use ticket that lets the browser open a service running
    // on the server's machine through the cloudcli origin.
    createTicket: (url: string) => post('/api/local-proxy/tickets', { url }),
  },

  executions: {
    capabilities: (provider?: string) =>
      get(`/api/executions/capabilities${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`),
    list: (params: { projectPath?: string; coordinatorSessionId?: string; batchId?: string; state?: string; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (params.projectPath) qs.set('projectPath', params.projectPath);
      if (params.coordinatorSessionId) qs.set('coordinatorSessionId', params.coordinatorSessionId);
      if (params.batchId) qs.set('batchId', params.batchId);
      if (params.state) qs.set('state', params.state);
      if (params.limit) qs.set('limit', String(params.limit));
      const suffix = qs.toString();
      return get(`/api/executions${suffix ? `?${suffix}` : ''}`);
    },
    get: (taskId: string) => get(`/api/executions/${encodeURIComponent(taskId)}`),
    dispatch: (body: Record<string, unknown>) => post('/api/executions', body),
    approve: (taskId: string, approvalId: string, approved: boolean) =>
      post(`/api/executions/${encodeURIComponent(taskId)}/approval`, { approvalId, approved }),
    confirmStopped: (taskId: string) =>
      post(`/api/executions/${encodeURIComponent(taskId)}/cancel`, { confirmStopped: true }),
    continueTask: (taskId: string, body: Record<string, unknown>) =>
      post(`/api/executions/${encodeURIComponent(taskId)}/continue`, body),
    cancel: (taskId: string, reason?: string) =>
      post(`/api/executions/${encodeURIComponent(taskId)}/cancel`, reason ? { reason } : {}),
    merge: (taskId: string, body: Record<string, unknown> = {}) =>
      post(`/api/executions/${encodeURIComponent(taskId)}/merge`, body),
    cleanup: (taskId: string, body: Record<string, unknown> = {}) =>
      post(`/api/executions/${encodeURIComponent(taskId)}/cleanup`, body),
    deleteRecord: (taskId: string) => del(`/api/executions/${encodeURIComponent(taskId)}`),
    cleanupRecords: () => post('/api/executions/records/cleanup', {}),
    callbacks: (params: { status?: string; coordinatorSessionId?: string } = {}) => {
      const qs = new URLSearchParams();
      if (params.status) qs.set('status', params.status);
      if (params.coordinatorSessionId) qs.set('coordinatorSessionId', params.coordinatorSessionId);
      const suffix = qs.toString();
      return get(`/api/executions/callbacks${suffix ? `?${suffix}` : ''}`);
    },
    retryCallback: (callbackId: string) =>
      post(`/api/executions/callbacks/${encodeURIComponent(callbackId)}/retry`, {}),
    dismissCallback: (callbackId: string) =>
      post(`/api/executions/callbacks/${encodeURIComponent(callbackId)}/dismiss`, {}),
    settings: () => get('/api/settings/execution'),
    saveSettings: (patch: Record<string, unknown>) => put('/api/settings/execution', patch),
  },

  voice: {
    health: () => get('/api/voice/health'),
    asrModel: () => get('/api/voice/asr/model'),
    asrModelAction: (action: string, modelId?: string) => post('/api/voice/asr/model/' + action, modelId ? { modelId } : {}),
    asrTicket: (signal?: AbortSignal) => post('/api/voice/stream/ticket', {}, {signal}),
    asrStatus: (clientRequestId: string) => get('/api/voice/stream/status?clientRequestId=' + encodeURIComponent(clientRequestId), { signal: AbortSignal.timeout(3000) }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
  },

  system: {
    // Self-update of a git checkout under PM2; `refresh` forces a `git fetch`.
    updateStatus: (refresh = false) => get(`/api/system/update/status${refresh ? '?refresh=1' : ''}`),
    update: (target?: string) => post('/api/system/update', { target }),
    // Whether the computer running the server is kept awake while agents work.
    keepAwake: () => get('/api/system/keep-awake'),
    saveKeepAwake: (enabled: boolean) => put('/api/system/keep-awake', { enabled }),
  },
};

// ---------------------------

//----------------- VOICE SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the CloudCLI proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the CloudCLI voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}

/** Fork: fetches one external (outside-project) file's content for the code editor document. */
export const readExternalFile = (filePath: string, projectId?: string, options: ApiRequestOptions = {}): Promise<Response> =>
  authenticatedFetch(
    `/api/file-tree/external-file?path=${encodeURIComponent(filePath)}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`,
    options,
  );

/** Fork: streams one external (allowlisted) file's bytes — chat markdown resolves local-path images through this. */
export const readExternalFileContent = (
  filePath: string,
  options: ApiRequestOptions = {},
  projectId?: string,
): Promise<Response> =>
  authenticatedFetch(
    `/api/file-tree/external-file/content?path=${encodeURIComponent(filePath)}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`,
    options,
  );

/** 鉴权申请图片地址；返回 URL 后由浏览器直接加载图片字节。 */
export const requestSignedUrls = (files: SignedMediaRequest[], options: ApiRequestOptions = {}) =>
  post('/api/media/signed-urls', { files }, options);

/** 鉴权批量探测本地路径是否可读；聊天渲染据此决定路径引用是否可点。 */
export const requestPathsExist = (items: PathExistenceRequest[], options: ApiRequestOptions = {}) =>
  post('/api/file-tree/paths/exists', { items }, options);

/** Downloads request a short-lived attachment link without reading the file body. */
export async function requestDownloadLink(source: SignedMediaRequest, name: string, signal: AbortSignal) {
  const result = await readApiJson<{ url: string; expiresAt: number }>(
    await post('/api/media/download-url', { file: source, name: source.kind === 'asset' ? name : undefined }, { signal }),
  );
  if (!result.url?.startsWith('/api/media/download?ticket=') || !Number.isFinite(result.expiresAt)
    || result.expiresAt <= Date.now()) throw new Error('Invalid download link');
  return result;
}

/** Only the explicit share action reads attachment bytes. The ticket is the sole credential. */
export const fetchDownload = (url: string, signal: AbortSignal) =>
  fetch(url, { signal, referrerPolicy: 'no-referrer', credentials: 'omit', redirect: 'error' });
