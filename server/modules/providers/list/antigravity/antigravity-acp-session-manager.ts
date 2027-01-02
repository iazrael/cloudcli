/**
 * Antigravity ACP Session Manager
 *
 * One resident `agy acp` process per antigravity session, kept alive across
 * turns so the engine can push question/permission requests and background
 * task completions while no turn is in flight (docs/archive/引擎-Antigravity_2026-12-25.md).
 *
 * Processes spawn against the user's own Antigravity data directory
 * (`~/.gemini/antigravity-cli`), so conversations stay resumable from the
 * terminal and the session index stays the one the sidebar reads. The one
 * requirement is that `toolPermission` in its settings.json is not
 * `always-proceed` — the engine never emits `session/request_permission`
 * under it, which would leave the card bridge dead. The spawn prep rewrites
 * exactly that one value when found (read-merge-write, everything else
 * preserved; the engine's own default without the key asks, which is what
 * the cards need); mode-level behaviour is per session via
 * `session/set_mode`, so `--mode auto` usage stays hands-off.
 *
 * Conversation continuity survives process restarts: agy's ACP session ids
 * are its conversation ids, and `session/load` restores them. A failed load
 * fails the turn so the app session keeps its conversation mapping.
 *
 * @module antigravity-acp-session-manager
 */

import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import type { SessionDynamicMcpServer } from '@/shared/types.js';
import { AppError, readObjectRecord, readOptionalString, sanitizeLeafDirectoryName } from '@/shared/utils.js';

import { getAntigravityAcpDataRoot, getAntigravityCliDataDirArgs, getAntigravityDataRoot } from './antigravity-data-root.js';
import { AntigravityAcpModelConfig } from './antigravity-acp-model-config.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';
import { beginAntigravityAccountObservation } from './antigravity-account-observation.js';
import {
  AntigravityAcpClient,
  AcpConnectionClosedError,
} from './antigravity-acp-client.js';

const TRUSTED_WORKSPACES_LIMIT = 40;
/**
 * Isolated CLI settings subdirectory under `<dataRoot>` used by disposable
 * Antigravity side-question (`--cli_dir_name`) processes so `toolPermission:
 * 'strict'` can be enforced without mutating the user's main `settings.json`.
 * Consumed by `antigravity-fork.provider.ts` and tests.
 */
export const SIDE_QUESTION_CLI_DIR_NAME = 'cloudcli-side-question';
const SIDE_QUESTION_DENIED_PERMISSIONS = [
  'write_file(*)',
  'command(*)',
  'unsandboxed(*)',
  'mcp(*)',
  'read_url(*)',
  'execute_url(*)',
] as const;

let settingsWrite = Promise.resolve();
let sideQuestionSettingsWrite = Promise.resolve();
const liveSessionManagers = new Set<AntigravityAcpSessionManager>();

/**
 * Verifies no live manager has active turns, background commands, or pending
 * cards for `appSessionId`, then closes any idle resident ACP process and waits
 * for it to exit before callers fork or detach the underlying native store.
 * Avoids importing `antigravity-runtime.provider.ts` (which would close the
 * runtime -> session-title -> sessions init cycle).
 * Consumers: `AntigravitySessionsProvider.rewindSession`.
 */
export async function releaseActiveAntigravityResidentSession(appSessionId: string): Promise<void> {
  for (const manager of liveSessionManagers) {
    if (manager.hasSessionWork(appSessionId)) {
      throw new AppError('Wait for the session to finish, or answer any pending card, before editing a message.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }
  }
  await Promise.all([...liveSessionManagers].map((manager) => manager.releaseAndWaitSession(appSessionId)));
}

/** Updates the native settings pin before spawn. Also used by the settings tests. */
export function ensureAcpPermissionsPinned(cwd: string): Promise<void> {
  const dir = getAntigravityDataRoot();
  const write = settingsWrite.then(() => updatePinnedSettings(dir, cwd));
  // One failed update must not poison the queue for later sessions.
  settingsWrite = write.catch(() => {});
  return write;
}

/**
 * Ensures the isolated side-question CLI directory has `toolPermission:
 * 'strict'` and trusts `cwd`, without touching the user's main
 * `settings.json`. Consumed by `antigravity-fork.provider.ts` and tests.
 */
export function ensureSideQuestionSettingsPinned(cwd: string): Promise<void> {
  const dir = path.join(getAntigravityDataRoot(), SIDE_QUESTION_CLI_DIR_NAME);
  const write = sideQuestionSettingsWrite.then(() => updateSideQuestionSettings(dir, cwd));
  sideQuestionSettingsWrite = write.catch(() => {});
  return write;
}

async function updateSideQuestionSettings(dir: string, cwd: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const settingsPath = path.join(dir, 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    const current = readObjectRecord(JSON.parse(await fsp.readFile(settingsPath, 'utf8')));
    if (current) settings = current;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  settings.toolPermission = 'strict';
  // Defense in depth alongside `strict` + ACP permission-callback allowlist:
  // engine-level deny rules block writes, shell commands, MCP, and network URL
  // tools before `session/request_permission` is even emitted, without tying
  // side questions to version-specific `--agent` tool-registry names.
  settings.permissions = {
    allow: [],
    ask: [],
    deny: [...SIDE_QUESTION_DENIED_PERMISSIONS],
  };
  const trusted = Array.isArray(settings.trustedWorkspaces)
    ? settings.trustedWorkspaces.filter((entry): entry is string => typeof entry === 'string')
    : [];
  settings.trustedWorkspaces = [...trusted.filter((entry) => entry !== cwd), cwd].slice(-TRUSTED_WORKSPACES_LIMIT);
  const temporaryPath = path.join(dir, `.settings-${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fsp.rename(temporaryPath, settingsPath);
  } finally {
    await fsp.rm(temporaryPath, { force: true });
  }
}

async function updatePinnedSettings(dir: string, cwd: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const settingsPath = path.join(dir, 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    const current = readObjectRecord(JSON.parse(await fsp.readFile(settingsPath, 'utf8')));
    if (!current) throw new Error('Antigravity ACP settings must be a JSON object');
    settings = current;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // The engine's default (no key) asks, and 'strict' asks; the only value
  // that kills the card bridge is 'always-proceed'. Intervene on that one
  // value and leave every other choice — including the key's absence — to
  // the user.
  if (settings.toolPermission === 'always-proceed') {
    console.info(`[AntigravityAcp] settings.json toolPermission 'always-proceed' suppresses every permission request; pinning it to 'request-review' (the ACP card bridge requires it).`);
    settings.toolPermission = 'request-review';
  }
  const trusted = Array.isArray(settings.trustedWorkspaces)
    ? settings.trustedWorkspaces.filter((entry): entry is string => typeof entry === 'string')
    : [];
  settings.trustedWorkspaces = [...trusted.filter((entry) => entry !== cwd), cwd].slice(-TRUSTED_WORKSPACES_LIMIT);
  const temporaryPath = path.join(dir, `.settings-${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fsp.rename(temporaryPath, settingsPath);
  } finally {
    await fsp.rm(temporaryPath, { force: true });
  }
}

async function hasNativeConversation(dataRoot: string, sessionId: string): Promise<boolean> {
  const base = path.join(dataRoot, 'conversations', sessionId);
  try {
    if ((await fsp.stat(`${base}.db`)).isFile()) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    return (await fsp.stat(base)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

/**
 * Verifies that `sessionId` exists in the active Antigravity data root before
 * spawning an ACP process. Consumed by `antigravity-acp-session-manager.ts`
 * and `antigravity-fork.provider.ts`.
 */
export async function checkResumeSource(sessionId: string): Promise<void> {
  const safeId = sanitizeLeafDirectoryName(sessionId, 'Antigravity session ID');
  if (safeId === '.') throw new Error('Invalid Antigravity session ID.');
  // agy 1.5.14 acknowledges loads for missing IDs. The session is only
  // usable if its native conversation is present in the shared data root
  // (print and ACP conversations live in the same store now). Conversations
  // from the retired managed directory are history-only: their files are not
  // in this store, and loading one would falsely succeed then fail at
  // prompt time.
  if (await hasNativeConversation(getAntigravityDataRoot(), safeId)) return;
  if (await hasNativeConversation(getAntigravityAcpDataRoot(), safeId)) {
    throw new Error('This Antigravity conversation was created in the retired managed directory; its history stays readable, but resuming needs a new conversation.');
  }
  throw new Error(`Antigravity conversation ${safeId} was not found in the Antigravity data directory.`);
}

/** Session identity and configuration used by the runtime after it acquires a turn. */
type AcpSessionHandle = {
  client: AntigravityAcpClient;
  /** agy conversation id (equals the ACP session id). */
  sessionId: string;
  availableModeIds: string[];
  modelConfig: AntigravityAcpModelConfig;
  /**
   * How this turn got its conversation: `started` (session/new), `resumed`
   * (session/load, which replays the history as live frames), or `reused`
   * (a later turn on the resident process — nothing is replayed, so the
   * runtime's replay guard must stay off or it eats reply chunks that
   * happen to quote the transcript tail).
   */
  continuity: 'resumed' | 'started' | 'reused';
};

type AcpAcquireOptions = {
  cwd: string;
  /** agy conversation id to restore via `session/load`; null opens a new one. */
  resumeProviderSessionId?: string | null;
  /** Spawns with `--dangerously-skip-permissions` (bypass modes). */
  skipPermissions?: boolean;
  /**
   * Disables default user customizations/MCP servers and omits the managed
   * execution session env var so ephemeral background prompts never load user
   * MCPs or trigger ExecutionMCP 401 rejections.
   */
  disableMcp?: boolean;
  /** Per-session dynamic MCP servers injected into ACP `session/new` and `session/load`. */
  sessionMcpServers?: SessionDynamicMcpServer[];
  /** Fixed L0-only Bot system prompt appended via ACP `_meta.antigravity.systemPrompt.append`. */
  botSystemPrompt?: string;
};

/**
 * Serializes server-injected per-session dynamic MCP servers into Antigravity
 * ACP's `mcpServers` array format (coexists with `~/.gemini/config/mcp_config.json`)
 * and returns a hashed fingerprint for resident process reuse checks.
 *
 * Consumed by `AntigravityAcpSessionManager.acquire` and ACP session-manager tests.
 */
export function buildAntigravitySessionMcpPayload(
  extraServers: readonly SessionDynamicMcpServer[] | undefined,
): {
  mcpServers: Array<Record<string, unknown>>;
  fingerprint: string;
} {
  const mcpServers: Array<Record<string, unknown>> = [];
  const canonicalEntries: Array<Record<string, unknown>> = [];

  if (Array.isArray(extraServers)) {
    for (const extra of extraServers) {
      const name = extra?.name?.trim();
      if (!name) {
        continue;
      }
      if (extra.type === 'stdio') {
        const sortedEnv = Object.entries(extra.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
        mcpServers.push({
          name,
          command: extra.command,
          args: [...extra.args],
          ...(extra.cwd ? { cwd: extra.cwd } : {}),
          env: sortedEnv.map(([envName, value]) => ({ name: envName, value })),
        });
        canonicalEntries.push({
          type: 'stdio',
          name,
          command: extra.command,
          args: [...extra.args],
          cwd: extra.cwd ?? null,
          env: sortedEnv,
        });
      } else if (extra.type === 'http') {
        const sortedHeaders = Object.entries(extra.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
        mcpServers.push({
          type: 'http',
          name,
          url: extra.url,
          headers: sortedHeaders.map(([headerName, value]) => ({ name: headerName, value })),
        });
        canonicalEntries.push({
          type: 'http',
          name,
          url: extra.url,
          headers: sortedHeaders,
        });
      }
    }
  }

  const fingerprint = canonicalEntries.length === 0
    ? ''
    : createHash('sha256').update(JSON.stringify(canonicalEntries)).digest('hex');

  return { mcpServers, fingerprint };
}

type AcpManagerEvents = {
  onSessionExit: (appSessionId: string, info: { code: number | null; signal: NodeJS.Signals | null }, client: AntigravityAcpClient) => void;
  hasPendingCards?: (appSessionId: string) => boolean;
};

function readIdleRecycleMs(): number {
  const minutes = Number(process.env.CLOUDCLI_ANTIGRAVITY_ACP_IDLE_MINUTES ?? '10');
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.min(minutes * 60_000, 2_147_483_647);
}

// The managed execution bridge's session-env var, owned by
// server/modules/execution/execution-managed-mcp.service.ts. A literal here
// because importing the execution module from providers closes a cycle.
const EXECUTION_SESSION_ENV = 'CLOUDCLI_EXECUTION_SESSION';

/** Capacity reported by provider-runtime to the execution scheduler. */
export function readMaxResidentSessions(): number {
  const raw = Number(process.env.CLOUDCLI_ANTIGRAVITY_ACP_MAX_RESIDENT ?? '4');
  if (!Number.isFinite(raw) || raw < 1) return 4;
  return Math.floor(raw);
}

type ManagedSession = {
  client: AntigravityAcpClient;
  cwd: string;
  skipPermissions: boolean;
  disableMcp: boolean;
  dynamicMcpFingerprint: string;
  botSystemPromptFingerprint: string;
  handle?: AcpSessionHandle;
  busy: boolean;
  backgroundCommands: Set<string>;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  cancelTimer?: NodeJS.Timeout;
};

/** Owns process lifetime and turn reservations for the Antigravity runtime. */
export class AntigravityAcpSessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly opening = new Map<string, AbortController>();
  private readonly closedAdmissions = new Set<string>();
  private readonly idleMs = readIdleRecycleMs();
  private readonly maxResident = readMaxResidentSessions();
  private closed = false;

  constructor(
    private readonly events: AcpManagerEvents,
    private readonly enginePath: string,
  ) {
    liveSessionManagers.add(this);
  }

  /** Reserves one turn before any asynchronous startup or replacement. */
  async acquire(appSessionId: string, options: AcpAcquireOptions): Promise<AcpSessionHandle> {
    if (this.closed) throw new Error('Antigravity ACP is shutting down');
    if (this.closedAdmissions.has(appSessionId)) {
      throw new Error(`Antigravity session ${appSessionId} admission is closed`);
    }
    const existing = this.sessions.get(appSessionId);
    if (existing?.busy || this.opening.has(appSessionId)) {
      throw new Error(`Antigravity session ${appSessionId} is busy with another turn`);
    }

    const skipPermissions = options.skipPermissions === true;
    const disableMcp = options.disableMcp === true;
    const { mcpServers, fingerprint: dynamicMcpFingerprint } = disableMcp
      ? { mcpServers: [], fingerprint: '' }
      : buildAntigravitySessionMcpPayload(options.sessionMcpServers);
    const botSystemPrompt = readOptionalString(options.botSystemPrompt) ?? null;
    const botSystemPromptFingerprint = botSystemPrompt
      ? createHash('sha256').update(botSystemPrompt).digest('hex')
      : '';
    const requestedResumeId = options.resumeProviderSessionId || undefined;
    const resumeId = requestedResumeId ?? existing?.handle?.sessionId;
    if (existing && !existing.client.isClosed()) {
      const sameConversation = !requestedResumeId || existing.handle?.sessionId === requestedResumeId;
      const matching = sameConversation
        && existing.cwd === options.cwd
        && existing.skipPermissions === skipPermissions
        && existing.disableMcp === disableMcp
        && existing.dynamicMcpFingerprint === dynamicMcpFingerprint
        && existing.botSystemPromptFingerprint === botSystemPromptFingerprint;

      if (this.events.hasPendingCards?.(appSessionId)) {
        throw new Error('Antigravity is waiting for a pending card. Answer it before sending another message.');
      }
      if (matching && existing.handle) {
        existing.busy = true;
        existing.lastUsedAt = Date.now();
        this.clearIdleTimer(existing);
        // Mutated in place: release() matches the handle by identity, and the
        // turn that opened the process has already finished reading it.
        existing.handle.continuity = 'reused';
        return existing.handle;
      }
      if (existing.backgroundCommands.size > 0) {
        throw new Error('Antigravity cannot change the workspace or startup permissions while background commands are running. Retry after they finish.');
      }
    }

    this.evictIdleSessionsIfOverLimit(appSessionId);

    const opening = new AbortController();
    this.opening.set(appSessionId, opening);
    let accountObservation: ReturnType<typeof beginAntigravityAccountObservation> | undefined;
    try {
      if (existing) await this.stopAndWait(existing);
      opening.signal.throwIfAborted();
      if (resumeId) await checkResumeSource(resumeId);
      opening.signal.throwIfAborted();
      await ensureAcpPermissionsPinned(options.cwd);
      opening.signal.throwIfAborted();

      const spawnArgs = ['acp', ...getAntigravityCliDataDirArgs(), '--add-dir', options.cwd];
      if (skipPermissions) spawnArgs.push('--dangerously-skip-permissions');
      if (disableMcp) spawnArgs.push('--include-default-customizations=false');
      const env: NodeJS.ProcessEnv = { ...buildAntigravitySubprocessEnv() };
      if (disableMcp) {
        delete env[EXECUTION_SESSION_ENV];
      } else {
        // One process per app session: the managed execution bridge spawned
        // from agy's own config reads its caller's session id from here.
        env[EXECUTION_SESSION_ENV] = appSessionId;
      }
      accountObservation = beginAntigravityAccountObservation(this.enginePath);
      const client = new AntigravityAcpClient({
        enginePath: this.enginePath,
        args: spawnArgs,
        cwd: options.cwd,
        env,
        onDiagnostic: (line) => console.debug(`[AntigravityAcp] ${line}`),
      });
      const session: ManagedSession = { client, cwd: options.cwd, skipPermissions, disableMcp, dynamicMcpFingerprint, botSystemPromptFingerprint, busy: true, backgroundCommands: new Set(), lastUsedAt: Date.now() };
      this.sessions.set(appSessionId, session);
      void client.whenExit().then((info) => {
        if (this.sessions.get(appSessionId) !== session) return;
        this.sessions.delete(appSessionId);
        this.clearIdleTimer(session);
        clearTimeout(session.cancelTimer);
        this.events.onSessionExit(appSessionId, info, client);
      });

      client.handleServerRequest('session/request_permission', () => ({ outcome: { outcome: 'cancel' } }));
      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      });
      const workspace: Record<string, unknown> = { cwd: options.cwd, mcpServers };
      if (botSystemPrompt) {
        workspace._meta = { antigravity: { systemPrompt: { append: botSystemPrompt } } };
      }
      // A native handle must own notifications immediately after the result
      // frame, even when stdout delivers result + update in the same chunk.
      // Pre-response updates cannot override the later handshake snapshot.
      const acceptSession = (result: unknown) => {
        opening.signal.throwIfAborted();
        session.handle = this.toHandle(client, readObjectRecord(result), resumeId);
        this.trackBackgroundCommands(appSessionId, session, session.handle.sessionId);
      };
      const payload = readObjectRecord(resumeId
        ? await client.request('session/load', { ...workspace, sessionId: resumeId }, undefined, acceptSession)
        : await client.request('session/new', workspace, undefined, acceptSession));
      opening.signal.throwIfAborted();
      if (client.isClosed() || !session.handle) throw new Error('Antigravity ACP closed during setup');
      accountObservation.succeeded(payload);
      return session.handle;
    } catch (error) {
      if (!opening.signal.aborted) accountObservation?.failed(error);
      const failed = this.sessions.get(appSessionId);
      if (failed && failed !== existing) {
        failed.busy = false;
        failed.client.close();
      }
      throw error;
    } finally {
      this.opening.delete(appSessionId);
    }
  }

  /**
   * Releases a turn only if this exact handle still owns the resident process.
   * Non-resident turns wait for the ACP child process to exit so callers that
   * purge native session storage immediately after `run()` do not race shutdown writes.
   */
  release(
    appSessionId: string,
    handle: AcpSessionHandle,
    options: { residentBetweenTurns?: boolean } = {},
  ): Promise<void> | void {
    const session = this.sessions.get(appSessionId);
    if (!session || session.handle !== handle) return;
    clearTimeout(session.cancelTimer);
    session.cancelTimer = undefined;
    session.busy = false;
    session.lastUsedAt = Date.now();
    if (
      options.residentBetweenTurns === false
      && session.backgroundCommands.size === 0
      && !this.events.hasPendingCards?.(appSessionId)
    ) {
      return this.stopAndWait(session).catch((error: unknown) => {
        console.warn(
          `[AntigravityAcp] Non-resident session ${appSessionId} exit wait timed out:`,
          error instanceof Error ? error.message : String(error),
        );
      });
    }
    this.armIdleTimer(appSessionId, session);
  }

  /** Whether the session still has startup, turn, background-command, or pending-card work. */
  hasSessionWork(appSessionId: string): boolean {
    if (this.opening.has(appSessionId)) return true;
    const session = this.sessions.get(appSessionId);
    if (!session) return Boolean(this.events.hasPendingCards?.(appSessionId));
    return session.busy
      || session.backgroundCommands.size > 0
      || Boolean(this.events.hasPendingCards?.(appSessionId));
  }

  /** Blocks new turns for a session until {@link openSessionAdmission} is called. */
  closeSessionAdmission(appSessionId: string): void {
    this.closedAdmissions.add(appSessionId);
  }

  /** Re-enables turns for a session previously closed via {@link closeSessionAdmission}. */
  openSessionAdmission(appSessionId: string): void {
    this.closedAdmissions.delete(appSessionId);
  }

  /** Releases an idle resident process for a session without touching active work. */
  releaseSession(appSessionId: string): void {
    const session = this.sessions.get(appSessionId);
    if (!session || session.busy || session.backgroundCommands.size > 0) return;
    if (this.events.hasPendingCards?.(appSessionId)) return;
    // acquire can run before the closing process exits. Only the caller's
    // persisted mapping may resume a conversation after explicit release.
    delete session.handle;
    this.destroy(appSessionId);
  }

  /**
   * Releases an idle resident process and waits for it to exit so a subsequent
   * native fork does not race the dying process on the same conversation DB.
   */
  async releaseAndWaitSession(appSessionId: string): Promise<void> {
    if (this.hasSessionWork(appSessionId)) {
      throw new AppError('Wait for the session to finish, or answer any pending card, before editing a message.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }
    const session = this.sessions.get(appSessionId);
    if (!session) return;
    delete session.handle;
    await this.stopAndWait(session);
  }

  private evictIdleSessionsIfOverLimit(exceptAppSessionId: string): void {
    if (this.sessions.size < this.maxResident) return;
    const idleCandidates = [...this.sessions.entries()]
      .filter(([id, session]) => (
        id !== exceptAppSessionId
        && !session.busy
        && session.backgroundCommands.size === 0
        && !this.events.hasPendingCards?.(id)
      ))
      .sort((left, right) => left[1].lastUsedAt - right[1].lastUsedAt);
    while (this.sessions.size >= this.maxResident && idleCandidates.length > 0) {
      const [id] = idleCandidates.shift()!;
      console.info(`[AntigravityAcp] Evicting idle session process ${id} (maxResident=${this.maxResident})`);
      this.destroy(id);
    }
  }

  /** Cancels a foreground turn or an in-progress acquisition. */
  cancelTurn(appSessionId: string): boolean {
    const opening = this.opening.get(appSessionId);
    const session = this.sessions.get(appSessionId);
    if (opening) {
      opening.abort();
      session?.client.close();
      return true;
    }
    if (!session?.handle || !session.busy || session.client.isClosed()) return false;
    session.client.notify('session/cancel', { sessionId: session.handle.sessionId });
    session.cancelTimer ??= setTimeout(() => session.client.close(), 5_000);
    session.cancelTimer.unref();
    return true;
  }

  /** Stops a resident process. Its entry stays reserved until it exits. */
  destroy(appSessionId: string): void {
    this.opening.get(appSessionId)?.abort();
    const session = this.sessions.get(appSessionId);
    if (!session) return;
    this.clearIdleTimer(session);
    clearTimeout(session.cancelTimer);
    session.client.close();
  }

  /** Cancels acquisitions and closes every process during server shutdown. */
  async destroyAll(): Promise<void> {
    this.closed = true;
    liveSessionManagers.delete(this);
    for (const opening of this.opening.values()) opening.abort();
    await Promise.all([...this.sessions.values()].map((session) => this.stopAndWait(session)));
  }

  /** Live process count observed by the session manager tests. */
  get size(): number {
    return this.sessions.size;
  }

  private async stopAndWait(session: ManagedSession): Promise<void> {
    this.clearIdleTimer(session);
    clearTimeout(session.cancelTimer);
    session.client.close();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        session.client.whenExit(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Antigravity ACP did not exit after termination')), 5_000);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The models facet reads a live handle only; discovery never starts or revives a process. */
  getSessionCatalog(appSessionId: string) {
    return this.sessions.get(appSessionId)?.handle?.modelConfig.catalog() ?? null;
  }

  private trackBackgroundCommands(appSessionId: string, session: ManagedSession, sessionId: string): void {
    session.client.onNotification(({ method, params }) => {
      if (method !== 'session/update') return;
      const payload = readObjectRecord(params);
      if (payload?.sessionId !== sessionId) return;
      const update = readObjectRecord(payload.update);
      const callId = readOptionalString(update?.toolCallId);
      if (!callId || !update) return;
      const kind = update.sessionUpdate;
      if (kind !== 'tool_call' && kind !== 'tool_call_update') return;
      const status = update.status;
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        if (session.backgroundCommands.delete(callId)) this.armIdleTimer(appSessionId, session);
        return;
      }
      const input = readObjectRecord(update.args ?? update.rawInput);
      if (update.name === 'run_command' && input?.IsDaemon === true) {
        session.backgroundCommands.add(callId);
        this.clearIdleTimer(session);
      }
    });
  }

  private toHandle(
    client: AntigravityAcpClient,
    payload: Record<string, unknown> | null,
    resumeId?: string | null,
  ): AcpSessionHandle {
    const reportedId = readOptionalString(payload?.sessionId);
    const sessionId = reportedId ?? resumeId;
    if (!payload || !sessionId || (resumeId && reportedId && reportedId !== resumeId)) {
      throw new AcpConnectionClosedError('agy acp returned an invalid session identity', -32000);
    }
    const modes = readObjectRecord(payload?.modes);
    const modeList = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
    const modelConfig = new AntigravityAcpModelConfig(payload);
    modelConfig.observe(client, sessionId);
    return {
      client,
      sessionId,
      availableModeIds: modeList
        .map((mode) => readOptionalString(readObjectRecord(mode)?.id))
        .filter((id): id is string => Boolean(id)),
      modelConfig,
      continuity: resumeId ? 'resumed' : 'started',
    };
  }

  private armIdleTimer(appSessionId: string, session: ManagedSession): void {
    this.clearIdleTimer(session);
    if (this.idleMs <= 0 || session.busy || session.client.isClosed() || session.backgroundCommands.size > 0) return;
    session.idleTimer = setTimeout(() => {
      if (this.events.hasPendingCards?.(appSessionId)) {
        this.armIdleTimer(appSessionId, session);
        return;
      }
      console.info(`[AntigravityAcp] Recycling idle session process ${appSessionId}`);
      this.destroy(appSessionId);
    }, this.idleMs);
    session.idleTimer.unref();
  }

  private clearIdleTimer(session: ManagedSession): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
}
