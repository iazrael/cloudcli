/**
 * OpenCode Service API Client
 *
 * Thin typed wrapper over the handful of `opencode serve` HTTP endpoints the
 * runtime drives (verified against v2.0.31 with live probes): session
 * creation, model/agent/permission switches, prompting, interruption, and
 * the permission/form replies that answer the interactive cards.
 *
 * Every call authenticates with HTTP Basic (`opencode:<password>`) — the
 * scheme the CLI's own standalone server uses — and surfaces non-2xx answers
 * as `OpenCodeApiError` so callers can tell "session gone" from "service down".
 *
 * @module opencode-api.client
 */

//----------------- ENDPOINT & MODEL REFERENCES ------------

/** Ceiling for one API round trip; prompt/interrupt calls are short by design. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * One reachable `opencode serve` instance plus the credential to talk to it.
 *
 * Consumers: opencode service supervisor (producer), api client, event
 * stream (both consume `url` + `authorization`).
 */
export type OpenCodeServiceEndpoint = {
  /** Base URL, e.g. `http://127.0.0.1:57596`. */
  url: string;
  /** Full `Authorization` header value (Basic). */
  authorization: string;
};

/**
 * Model reference in the service API's object form. `variant` carries what
 * the UI calls reasoning effort (`low`/`high`/`max`/…); omitted = provider
 * default.
 *
 * Consumers: opencode runtime (per-message model switch), api client.
 */
export type OpenCodeModelRef = {
  providerID: string;
  id: string;
  variant?: string;
};

/**
 * Parses the `provider/model` or `provider/model#variant` string the UI and
 * catalog use into the object the service API requires (a plain string is
 * rejected with "Expected Model.Ref").
 *
 * Consumer: opencode runtime.
 */
export function parseOpenCodeModelRef(model: string, variant?: string | null): OpenCodeModelRef | null {
  const trimmed = model.trim();
  if (!trimmed) {
    return null;
  }
  const [withoutVariant, inlineVariant] = trimmed.split('#', 2);
  const slash = withoutVariant.indexOf('/');
  if (slash <= 0 || slash === withoutVariant.length - 1) {
    return null;
  }
  const ref: OpenCodeModelRef = {
    providerID: withoutVariant.slice(0, slash),
    id: withoutVariant.slice(slash + 1),
  };
  const resolvedVariant = (variant ?? inlineVariant ?? '').trim();
  if (resolvedVariant) {
    ref.variant = resolvedVariant;
  }
  return ref;
}

// ---------------------------

//----------------- REQUEST / RESPONSE SHAPES ------------

/** Session permission rule as the service stores it (`PATCH /api/session/:id`). */
export type OpenCodePermissionRule = {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
};

/** An MCP server as the service registers it (`PUT /api/experimental/mcp/:server`). */
export type OpenCodeMcpServerConfig =
  | { type: 'local'; command: string[]; cwd?: string; environment: Record<string, string>; codemode: boolean }
  | { type: 'remote'; url: string; headers: Record<string, string>; oauth: false; codemode: boolean };

/** One attachment on a prompt; `uri` is a `data:` or `file:` URI. */
export type OpenCodePromptFile = {
  uri: string;
  filename: string;
  mime: string;
};

/** Reply to a `permission.asked` request. */
export type OpenCodePermissionReply = {
  decision: 'once' | 'always' | 'reject';
  message?: string;
};

/** Form answers keyed by field key (`q0`, `q1`, …); multiselect values are arrays. */
export type OpenCodeFormAnswer = Record<string, string | string[]>;

/** What `GET /api/session/:id` tells the runtime (verified against v2.0.31). */
export type OpenCodeSessionSnapshot = {
  /** `succeeded` / `failed` / `interrupted` once a run finished; null while running or before any run. */
  outcome: string | null;
  /** Epoch ms when the session last went idle; null while a run is in flight. */
  idleAt: number | null;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | null;
};

// ---------------------------

/**
 * A non-2xx answer from the service.
 *
 * Consumer: opencode runtime and interaction bridge (map 404 on a session to
 * "session gone", everything else to a surfaced error).
 */
export class OpenCodeApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(method: string, path: string, status: number, body: unknown) {
    const detail = typeof body === 'object' && body !== null && 'message' in body
      ? String((body as { message: unknown }).message)
      : typeof body === 'string' && body.trim()
        ? body.trim().slice(0, 200)
        : '';
    super(`OpenCode API ${method} ${path} failed with ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'OpenCodeApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * True when the service does not know the endpoint at all, as opposed to an
 * endpoint that reports a missing session or server: the engine tags its own
 * errors with `_tag`, and an unknown route answers without one.
 *
 * Consumers: opencode session MCP servers and session settings (features an
 * older engine lacks).
 */
export function isMissingOpenCodeRoute(error: unknown): boolean {
  return error instanceof OpenCodeApiError
    && (error.status === 404 || error.status === 405)
    && !(typeof error.body === 'object' && error.body !== null && '_tag' in error.body);
}

/** The query that addresses one project directory of the service. */
const locationQuery = (directory: string): string => (
  `?${new URLSearchParams({ 'location[directory]': directory }).toString()}`
);

type FetchLike = typeof fetch;

/**
 * Typed client bound to one endpoint.
 *
 * Consumers: opencode runtime (session/prompt/interrupt), opencode
 * interaction bridge (permission/form replies). Tests inject `fetch`.
 */
export class OpenCodeApiClient {
  private readonly fetchImpl: FetchLike;

  constructor(
    readonly endpoint: OpenCodeServiceEndpoint,
    dependencies: { fetch?: FetchLike } = {},
  ) {
    this.fetchImpl = dependencies.fetch ?? fetch;
  }

  /** `POST /api/session` — anchored to `directory`; returns the new session id. */
  async createSession(input: {
    directory: string;
    title?: string;
    model?: OpenCodeModelRef;
    permissions?: OpenCodePermissionRule[];
  }): Promise<{ id: string }> {
    const body: Record<string, unknown> = { location: { directory: input.directory } };
    if (input.title) {
      body.title = input.title;
    }
    if (input.model) {
      body.model = input.model;
    }
    if (input.permissions) {
      body.permissions = input.permissions;
    }
    const result = await this.request<{ data?: { id?: unknown } }>('POST', '/api/session', body);
    const id = result?.data?.id;
    if (typeof id !== 'string' || !id) {
      throw new OpenCodeApiError('POST', '/api/session', 200, 'response carried no session id');
    }
    return { id };
  }

  /** `POST /api/session/:id/model` — persists the model (+ variant) for later prompts. */
  async switchModel(sessionId: string, model: OpenCodeModelRef): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model });
  }

  /** `POST /api/session/:id/agent` — `plan` (read-only) or `build`. */
  async switchAgent(sessionId: string, agent: string): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/agent`, { agent });
  }

  /** `PATCH /api/session/:id` — replaces the session's permission rule list. */
  async setPermissions(sessionId: string, permissions: OpenCodePermissionRule[]): Promise<void> {
    await this.request('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { permissions });
  }

  /** `POST /api/session/:id/prompt` — enqueues the user turn; events report progress. */
  async prompt(sessionId: string, input: { text: string; files?: OpenCodePromptFile[] }): Promise<{ messageId: string | null }> {
    const body: Record<string, unknown> = { text: input.text };
    if (input.files && input.files.length > 0) {
      body.files = input.files;
    }
    const result = await this.request<{ data?: { id?: unknown } }>(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      body,
    );
    const messageId = result?.data?.id;
    return { messageId: typeof messageId === 'string' ? messageId : null };
  }

  /**
   * `POST /api/session/:id/compact` — queues a manual compaction of the
   * session. It runs as an execution of its own and reports
   * `session.compaction.*` events; returns the queued input's id.
   */
  async compact(sessionId: string): Promise<{ inputId: string | null }> {
    const result = await this.request<{ data?: { id?: unknown } }>(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/compact`,
      {},
    );
    const inputId = result?.data?.id;
    return { inputId: typeof inputId === 'string' ? inputId : null };
  }

  /** `POST /api/session/:id/interrupt` — true when a run was actually stopped. */
  async interrupt(sessionId: string): Promise<boolean> {
    const result = await this.request<{ interrupted?: unknown }>(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
    );
    return result?.interrupted === true;
  }

  /** `POST /api/session/:id/permission/:requestId/reply`. */
  async replyPermission(sessionId: string, requestId: string, reply: OpenCodePermissionReply): Promise<void> {
    await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      reply,
    );
  }

  /** `POST /api/session/:id/form/:formId/reply`. */
  async replyForm(sessionId: string, formId: string, answer: OpenCodeFormAnswer): Promise<void> {
    await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
      { answer },
    );
  }

  /**
   * `DELETE /api/session/:id/form/:formId[?message=…]` — dismisses the form.
   * A message (query string, per the server handler) turns the dismissal into
   * model-facing feedback so the model continues; without one the question
   * tool treats it as a hard cancel.
   */
  async cancelForm(sessionId: string, formId: string, message?: string): Promise<void> {
    const query = message ? `?message=${encodeURIComponent(message)}` : '';
    await this.request(
      'DELETE',
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}${query}`,
    );
  }

  /**
   * `DELETE /api/session/:id` — removes the session and its children. The
   * side question uses it to take its ephemeral fork back off disk once the
   * answer is in, so the engine store never keeps a copy of the conversation.
   */
  async deleteSession(sessionId: string): Promise<void> {
    await this.request('DELETE', `/api/session/${encodeURIComponent(sessionId)}`);
  }

  /**
   * `GET /api/session/:id` — the session row. `outcome` and `time.idle` are
   * set once a run has finished (the runtime uses them to reconcile a run
   * whose terminal event was missed during a stream drop); `tokens` are the
   * session's running totals.
   */
  async getSession(sessionId: string): Promise<OpenCodeSessionSnapshot> {
    const result = await this.request<{ data?: Record<string, unknown> }>(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}`,
    );
    const data = result?.data ?? {};
    const time = (data.time ?? {}) as Record<string, unknown>;
    const tokens = (data.tokens ?? null) as Record<string, unknown> | null;
    const cache = (tokens?.cache ?? {}) as Record<string, unknown>;
    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    return {
      outcome: typeof data.outcome === 'string' ? data.outcome : null,
      idleAt: typeof time.idle === 'number' ? time.idle : null,
      tokens: tokens
        ? {
          input: num(tokens.input),
          output: num(tokens.output),
          reasoning: num(tokens.reasoning),
          cacheRead: num(cache.read),
          cacheWrite: num(cache.write),
        }
        : null,
    };
  }

  /**
   * `GET /api/session/:id/message` — the session's messages in transcript
   * order. Only ids matter for the fork translation, but the read returns the
   * full rows; the sort mirrors the engine's chronological reply so the
   * neighbor lookup behind an anchor cut is the true next message.
   */
  async listSessionMessages(sessionId: string): Promise<Array<{ id: string }>> {
    const result = await this.request<{ data?: unknown }>(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/message`,
    );
    const rows = Array.isArray(result?.data) ? result.data : [];
    const messages = rows
      .filter((row): row is Record<string, unknown> =>
        typeof row === 'object' && row !== null && typeof (row as Record<string, unknown>).id === 'string')
      .map((row) => {
        const record = row as Record<string, unknown>;
        const time = (record.time ?? {}) as Record<string, unknown>;
        const created = typeof time.created === 'number' ? time.created : 0;
        return { id: record.id as string, created };
      });
    messages.sort((left, right) => left.created - right.created);
    return messages.map(({ id }) => ({ id }));
  }

  /**
   * `POST /api/session/:id/fork` — copies the session into a new child one.
   * `before` is the message the copy stops AT (exclusive of it); omitting it
   * copies the whole conversation. The engine refuses an empty session.
   */
  async forkSession(sessionId: string, input: { before?: string } = {}): Promise<{ id: string; title?: string }> {
    const body: Record<string, unknown> = {};
    if (input.before) {
      body.before = input.before;
    }
    const result = await this.request<{ data?: Record<string, unknown> }>(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/fork`,
      body,
    );
    const data = result?.data ?? {};
    const id = typeof data.id === 'string' ? data.id : '';
    if (!id) {
      throw new OpenCodeApiError('POST', `/api/session/${encodeURIComponent(sessionId)}/fork`, 200, 'response carried no forked session id');
    }
    return {
      id,
      title: typeof data.title === 'string' ? data.title : undefined,
    };
  }

  /**
   * `POST /api/session/:id/generate` — one model answer to `prompt` that is
   * not written into the session. Takes as long as the model does, so the
   * caller's signal bounds it instead of the round-trip timeout.
   */
  async generateText(sessionId: string, prompt: string, signal: AbortSignal): Promise<string> {
    const result = await this.request<{ data?: { text?: unknown } }>(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/generate`,
      { prompt },
      signal,
    );
    return typeof result?.data?.text === 'string' ? result.data.text : '';
  }

  /**
   * `PUT /api/experimental/session/:id/instructions/entries/:key` — attaches
   * or replaces one durable block of the session's instructions. It survives
   * compaction and is not a message of the conversation.
   */
  async putInstruction(sessionId: string, key: string, value: string): Promise<void> {
    await this.request(
      'PUT',
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${encodeURIComponent(key)}`,
      { value },
    );
  }

  /** `DELETE` of the same entry; removing one that does not exist succeeds. */
  async removeInstruction(sessionId: string, key: string): Promise<void> {
    await this.request(
      'DELETE',
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${encodeURIComponent(key)}`,
    );
  }

  /**
   * `PUT /api/experimental/mcp/:server` — registers or replaces an MCP server
   * for one directory until the service exits; connecting starts at once.
   */
  async putMcpServer(directory: string, name: string, config: OpenCodeMcpServerConfig): Promise<void> {
    await this.request('PUT', `/api/experimental/mcp/${encodeURIComponent(name)}${locationQuery(directory)}`, { config });
  }

  /** `DELETE /api/experimental/mcp/:server` — stops a registered server and removes it. */
  async removeMcpServer(directory: string, name: string): Promise<void> {
    await this.request('DELETE', `/api/experimental/mcp/${encodeURIComponent(name)}${locationQuery(directory)}`);
  }

  /** `GET /api/mcp` — the directory's MCP servers and their connection state. */
  async listMcpServers(directory: string): Promise<Array<{ name: string; status: string }>> {
    const result = await this.request<{ data?: unknown }>('GET', `/api/mcp${locationQuery(directory)}`);
    const rows = Array.isArray(result?.data) ? result.data as Array<Record<string, unknown>> : [];
    return rows.flatMap((row) => {
      const status = (row?.status as { status?: unknown } | undefined)?.status;
      return typeof row?.name === 'string' && typeof status === 'string' ? [{ name: row.name, status }] : [];
    });
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.endpoint.url}${path}`, {
      method,
      headers: {
        authorization: this.endpoint.authorization,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A half-dead service must not hold a chat send for the network stack's
      // default (~5 min) timeout; every call here is a short API round trip.
      signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let parsed: unknown = text;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      throw new OpenCodeApiError(method, path, response.status, parsed);
    }
    return (text ? parsed : undefined) as T;
  }
}
