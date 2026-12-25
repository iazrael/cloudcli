/**
 * OpenCode Session MCP Servers
 *
 * Gives one chat session MCP servers no other session can see, which is how a
 * Bot receives its own tools and how the managed execution bridge learns which
 * session is calling it.
 *
 * `opencode serve` is one process for every chat, and it registers MCP servers
 * per project directory, not per session (verified live on 2.6.7). Isolation
 * therefore comes from two parts working together:
 *
 * - every server is registered under a name carrying a hash of the app session
 *   id (`ccs-<hash>-<name>`), with that session's own credentials;
 * - every session's permission rules deny all `ccs-*` tools and then allow only
 *   its own. The engine removes denied tools from the model's tool list, from
 *   its `execute` tool and from the sessions of its subagents.
 *
 * The servers exist only inside the running service: the user's OpenCode
 * configuration is never written, and a server is removed once its session has
 * been idle for a while.
 *
 * @module opencode-session-mcp
 */

import { createHash } from 'node:crypto';

import type { ProviderMcpServer, SessionDynamicMcpServer } from '@/shared/types.js';
import { errorMessage } from '@/shared/utils.js';

import {
  isMissingOpenCodeRoute,
  type OpenCodeApiClient,
  type OpenCodeMcpServerConfig,
  type OpenCodePermissionRule,
} from './opencode-api.client.js';

/** Prefix of every server cloudcli registers for a single session. */
const SESSION_SERVER_PREFIX = 'ccs';

/** `ccs-<hash>-`, in front of the name the caller gave the server. */
const SESSION_SERVER_NAME_PREFIX = new RegExp(`^${SESSION_SERVER_PREFIX}-[0-9a-f]{10}-`);

/** `ccs-<hash>-<server>_<tool>`; managed server names never contain an underscore. */
const SESSION_TOOL_PATTERN = new RegExp(`^${SESSION_SERVER_PREFIX}-[0-9a-f]{10}-([^_]+)_(.+)$`);

// The managed execution bridge's config name and session variable, owned by
// server/modules/execution/execution-managed-mcp.service.ts. Literals here
// because importing the execution module from providers closes a cycle.
const EXECUTION_MCP_SERVER_NAME = 'cloudcli-execution';
const EXECUTION_SESSION_ENV = 'CLOUDCLI_EXECUTION_SESSION';

/** How long the servers of an idle session stay registered. */
const DEFAULT_IDLE_MS = 10 * 60_000;
/** How long a turn waits for a server it can do without. */
const DEFAULT_READY_TIMEOUT_MS = 10_000;
/** How long a turn waits for a server it needs; the turn fails afterwards. */
const DEFAULT_REQUIRED_READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 100;

/**
 * Hides the servers a session may only use as its own copy. Part of the rules
 * of every session:
 *
 * - the per-session servers, so a chat never sees the tools of a Bot working
 *   in the same directory;
 * - the execution bridge of the user's configuration. It carries no session
 *   identity, so the server would take its calls for an external orchestrator
 *   and skip the checks on the session. A session whose own copy could not be
 *   registered therefore has no orchestration tools at all.
 *
 * Consumers: `resolveOpenCodeSessionMcpRules` and the side question's fork.
 */
export const DENY_SHARED_MCP_RULES: readonly OpenCodePermissionRule[] = [
  { action: `${SESSION_SERVER_PREFIX}-*`, resource: '*', effect: 'deny' },
  { action: `${EXECUTION_MCP_SERVER_NAME}_*`, resource: '*', effect: 'deny' },
];

/** The part of a server name that identifies one app session. */
function sessionServerPrefix(appSessionId: string): string {
  const hash = createHash('sha256').update(appSessionId).digest('hex').slice(0, 10);
  return `${SESSION_SERVER_PREFIX}-${hash}`;
}

/**
 * The permission rules that expose exactly the session's own servers. The
 * engine applies the last rule that matches, so the order matters.
 *
 * Consumers: opencode runtime, which appends them to the permission mode's
 * rules; tests.
 */
export function resolveOpenCodeSessionMcpRules(
  appSessionId: string,
  servers: readonly SessionDynamicMcpServer[],
): OpenCodePermissionRule[] {
  const rules = [...DENY_SHARED_MCP_RULES];
  if (servers.length > 0) {
    rules.push({ action: `${sessionServerPrefix(appSessionId)}-*`, resource: '*', effect: 'allow' });
  }
  return rules;
}

/**
 * The servers one session should run with: the ones the caller injected, plus
 * the managed execution bridge bound to this session when the user's
 * configuration registers it.
 *
 * Consumers: opencode runtime; tests.
 */
export function buildOpenCodeSessionMcpServers(
  appSessionId: string,
  injected: readonly SessionDynamicMcpServer[],
  configured: readonly ProviderMcpServer[],
): SessionDynamicMcpServer[] {
  const bridge = configured.find((server) => server.name === EXECUTION_MCP_SERVER_NAME);
  if (
    !bridge?.command
    || bridge.transport !== 'stdio'
    || injected.some((server) => server.name === EXECUTION_MCP_SERVER_NAME)
  ) {
    return [...injected];
  }
  return [...injected, {
    type: 'stdio',
    name: bridge.name,
    command: bridge.command,
    args: bridge.args ?? [],
    env: { ...bridge.env, [EXECUTION_SESSION_ENV]: appSessionId },
  }];
}

/**
 * Turns the engine's name for a per-session tool into the `mcp__server__tool`
 * form the client already draws for other engines; null for any other tool.
 *
 * Consumer: `toClientToolName` in `opencode-subagent.ts`.
 */
export function toSessionMcpToolName(engineToolName: string): string | null {
  const match = SESSION_TOOL_PATTERN.exec(engineToolName);
  return match ? `mcp__${match[1]}__${match[2]}` : null;
}

/** Converts a server descriptor into the shape the service accepts. */
function toEngineConfig(server: SessionDynamicMcpServer): OpenCodeMcpServerConfig {
  // `codemode: false` lists the tools directly instead of hiding them behind
  // the engine's `execute` tool.
  return server.type === 'stdio'
    ? {
      type: 'local',
      command: [server.command, ...server.args],
      ...(server.cwd ? { cwd: server.cwd } : {}),
      environment: server.env ?? {},
      codemode: false,
    }
    : { type: 'remote', url: server.url, headers: server.headers ?? {}, oauth: false, codemode: false };
}

/** What is registered for one app session. */
type SessionBinding = {
  client: OpenCodeApiClient;
  directory: string;
  /** Serialized config by engine server name. */
  servers: Map<string, string>;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

type ManagerDependencies = {
  /** Whether the engine still works for the session, a background agent included. */
  isSessionBusy: (appSessionId: string) => boolean;
  idleMs?: number;
  readyTimeoutMs?: number;
  requiredReadyTimeoutMs?: number;
};

/**
 * Registers per-session MCP servers with the running service and removes them
 * again once their session is idle.
 *
 * Consumer: opencode runtime (one instance per service supervisor).
 */
export class OpenCodeSessionMcpManager {
  private readonly bindings = new Map<string, SessionBinding>();
  /** Removals still in flight, so a new turn does not race its own cleanup. */
  private readonly removals = new Map<string, Promise<void>>();
  private readonly idleMs: number;
  private readonly readyTimeoutMs: number;
  private readonly requiredReadyTimeoutMs: number;

  constructor(private readonly dependencies: ManagerDependencies) {
    this.idleMs = dependencies.idleMs ?? DEFAULT_IDLE_MS;
    this.readyTimeoutMs = dependencies.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.requiredReadyTimeoutMs = dependencies.requiredReadyTimeoutMs ?? DEFAULT_REQUIRED_READY_TIMEOUT_MS;
  }

  /**
   * Makes the service run exactly these servers for the session and waits, for
   * a bounded time, until they are connected.
   *
   * Rejects when a server named in `requiredNames` cannot be registered or does
   * not connect: a Bot that answers without its tools looks like one that
   * works. The next turn tries again. Any other server is logged and the turn
   * goes on without it.
   *
   * Servers that are already registered with the same configuration are left
   * alone, unless the service lost or failed them since.
   */
  async apply(
    client: OpenCodeApiClient,
    appSessionId: string,
    directory: string,
    servers: readonly SessionDynamicMcpServer[],
    requiredNames: readonly string[] = [],
  ): Promise<void> {
    await this.removals.get(appSessionId);
    if (this.bindings.has(appSessionId) && this.bindings.get(appSessionId)?.directory !== directory) {
      await this.remove(appSessionId);
    }
    const existing = this.bindings.get(appSessionId);
    if (servers.length === 0 && !existing) {
      return;
    }
    const binding: SessionBinding = existing ?? { client, directory, servers: new Map(), idleTimer: null };
    this.bindings.set(appSessionId, binding);
    binding.client = client;
    this.clearIdleTimer(binding);

    const toEngineName = (serverName: string) => `${sessionServerPrefix(appSessionId)}-${serverName}`;
    const wanted = new Map(servers.map((server) => [toEngineName(server.name), toEngineConfig(server)]));
    const required = requiredNames.map(toEngineName);
    for (const name of [...binding.servers.keys()]) {
      if (!wanted.has(name)) {
        await this.removeServer(binding, name);
        binding.servers.delete(name);
      }
    }
    if (wanted.size === 0) {
      this.bindings.delete(appSessionId);
      return;
    }

    const live = binding.servers.size > 0 ? await this.readStatuses(client, directory) : new Map<string, string>();
    for (const [name, config] of wanted) {
      const serialized = JSON.stringify(config);
      const status = live.get(name);
      if (binding.servers.get(name) === serialized && status !== undefined && status !== 'failed') {
        continue;
      }
      try {
        await client.putMcpServer(directory, name, config);
        binding.servers.set(name, serialized);
      } catch (error) {
        binding.servers.delete(name);
        if (required.includes(name)) {
          throw error;
        }
        console.warn(`[OpenCode] failed to register the session MCP server "${name}":`, errorMessage(error));
      }
    }
    await this.waitUntilConnected(
      client,
      directory,
      required,
      [...binding.servers.keys()].filter((name) => !required.includes(name)),
    );
  }

  /**
   * Ends a turn. The servers stay for the next message and are removed after
   * the idle period; `immediately` removes them at once, for a detached run
   * whose session gets no further message.
   */
  release(appSessionId: string, options: { immediately?: boolean } = {}): void {
    const binding = this.bindings.get(appSessionId);
    if (!binding) {
      return;
    }
    this.clearIdleTimer(binding);
    const delay = options.immediately && !this.dependencies.isSessionBusy(appSessionId) ? 0 : this.idleMs;
    if (delay === 0) {
      void this.remove(appSessionId);
      return;
    }
    binding.idleTimer = setTimeout(() => {
      if (this.dependencies.isSessionBusy(appSessionId)) {
        this.release(appSessionId, options);
      } else {
        void this.remove(appSessionId);
      }
    }, delay);
    binding.idleTimer.unref?.();
  }

  /** Forgets everything: the service exited and took its servers with it. */
  reset(): void {
    for (const binding of this.bindings.values()) {
      this.clearIdleTimer(binding);
    }
    this.bindings.clear();
  }

  private remove(appSessionId: string): Promise<void> {
    const binding = this.bindings.get(appSessionId);
    if (!binding) {
      return Promise.resolve();
    }
    this.clearIdleTimer(binding);
    this.bindings.delete(appSessionId);
    const removal = Promise.all([...binding.servers.keys()].map((name) => this.removeServer(binding, name)))
      .then(() => {
        if (this.removals.get(appSessionId) === removal) {
          this.removals.delete(appSessionId);
        }
      });
    this.removals.set(appSessionId, removal);
    return removal;
  }

  /** Never rejects: a server that stays behind is hidden from every other session. */
  private async removeServer(binding: SessionBinding, name: string): Promise<void> {
    try {
      await binding.client.removeMcpServer(binding.directory, name);
    } catch (error) {
      console.warn(`[OpenCode] failed to remove the session MCP server "${name}":`, errorMessage(error));
    }
  }

  /** Resolves once every server has settled; rejects unless all of `required` are connected. */
  private async waitUntilConnected(
    client: OpenCodeApiClient,
    directory: string,
    required: readonly string[],
    optional: readonly string[],
  ): Promise<void> {
    const startedAt = Date.now();
    for (;;) {
      const statuses = await this.readStatuses(client, directory);
      const elapsed = Date.now() - startedAt;
      const unavailable = required.filter((name) => statuses.get(name) !== 'connected');
      // A state the service could not report yet may still turn out connected.
      const canStillConnect = unavailable.every((name) => ['pending', undefined].includes(statuses.get(name)));
      if (unavailable.length > 0 && (!canStillConnect || elapsed >= this.requiredReadyTimeoutMs)) {
        const states = unavailable.map((name) => (
          `${name.replace(SESSION_SERVER_NAME_PREFIX, '')}: ${statuses.get(name) ?? 'no state reported'}`
        ));
        throw new Error(
          `OpenCode could not connect the tools this session needs (${states.join(', ')}). `
          + 'The message was not sent. Please try again.',
        );
      }
      const waiting = optional.filter((name) => statuses.get(name) === 'pending');
      if (unavailable.length === 0 && (waiting.length === 0 || elapsed >= this.readyTimeoutMs)) {
        const missing = optional.filter((name) => statuses.get(name) !== 'connected');
        if (missing.length > 0) {
          console.warn('[OpenCode] session MCP servers are not connected; continuing the turn without them:', missing);
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
  }

  /** Connection state by server name; empty when the service cannot say. */
  private async readStatuses(client: OpenCodeApiClient, directory: string): Promise<Map<string, string>> {
    try {
      return new Map((await client.listMcpServers(directory)).map((server) => [server.name, server.status]));
    } catch (error) {
      console.warn('[OpenCode] failed to read the MCP server states:', errorMessage(error));
      return new Map();
    }
  }

  private clearIdleTimer(binding: SessionBinding): void {
    if (binding.idleTimer) {
      clearTimeout(binding.idleTimer);
      binding.idleTimer = null;
    }
  }
}

/**
 * Words the failure of a Bot turn on a service that predates the per-session
 * endpoints; null when the error has another cause.
 *
 * Consumer: opencode runtime.
 */
export function describeMissingBotSupport(error: unknown): string | null {
  return isMissingOpenCodeRoute(error)
    ? 'This OpenCode version cannot run a Bot: its service has no per-session tools or instructions. '
      + 'Update OpenCode with `opencode upgrade`, restart CloudCLI and try again.'
    : null;
}
