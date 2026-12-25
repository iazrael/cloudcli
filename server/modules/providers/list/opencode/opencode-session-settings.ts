/**
 * OpenCode Session Settings
 *
 * Maps the UI permission mode onto the service-side controls and remembers
 * what has already been applied to each provider session, so a run only
 * issues the agent/permission/model switches that actually change
 * something (switching to `plan` enqueues a system reminder every time, so
 * repeating it per message would spam the transcript).
 *
 * The engine's default build agent allows every tool (verified live: a shell
 * call never asks on its own), so "ask" rules are what make permission cards
 * appear; read-only tools stay allowed in every mode.
 *
 * @module opencode-session-settings
 */

import {
  isMissingOpenCodeRoute,
  type OpenCodeApiClient,
  type OpenCodeModelRef,
  type OpenCodePermissionRule,
} from './opencode-api.client.js';

/** The instruction entry that carries a Bot's persona and rules. */
const BOT_INSTRUCTION_KEY = 'cloudcli-bot';

/** Actions a permission mode gates. */
const MUTATING_ACTIONS = ['shell', 'edit', 'write', 'patch'] as const;

/** What a UI permission mode means on the service. */
export type OpenCodeSessionSettings = {
  agent: 'build' | 'plan';
  permissions: OpenCodePermissionRule[];
};

/**
 * - plan              → the read-only `plan` agent (it denies edits itself)
 *                       plus ask rules for every mutating action.
 * - acceptEdits       → edits auto-allowed, shell still asks.
 * - bypassPermissions → no rules; the engine's default allows everything.
 * - default           → every mutating action asks.
 *
 * Consumers: opencode runtime; referenced by the capability catalog's
 * opencode comment; tests.
 */
export function resolveOpenCodeSessionSettings(permissionMode: unknown): OpenCodeSessionSettings {
  const askAll = MUTATING_ACTIONS.map((action) => ({ action, resource: '*', effect: 'ask' as const }));
  switch (permissionMode) {
    case 'plan':
      return { agent: 'plan', permissions: askAll };
    case 'acceptEdits':
      return { agent: 'build', permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] };
    case 'bypassPermissions':
      return { agent: 'build', permissions: [] };
    default:
      return { agent: 'build', permissions: askAll };
  }
}

/**
 * Applies settings and model to provider sessions, skipping switches the
 * session already carries. `reset()` forgets everything after the service
 * restarts (a fresh server has no memory of earlier switches).
 *
 * Consumer: opencode runtime.
 */
export class OpenCodeSessionSettingsApplier {
  private readonly agents = new Map<string, string>();
  private readonly permissions = new Map<string, string>();
  private readonly models = new Map<string, string>();
  /** The Bot instructions each session carries; null when it is known to carry none. */
  private readonly instructions = new Map<string, string | null>();

  async apply(client: OpenCodeApiClient, providerSessionId: string, settings: OpenCodeSessionSettings): Promise<void> {
    if (this.agents.get(providerSessionId) !== settings.agent) {
      await client.switchAgent(providerSessionId, settings.agent);
      this.agents.set(providerSessionId, settings.agent);
    }
    const permissionKey = JSON.stringify(settings.permissions);
    if (this.permissions.get(providerSessionId) !== permissionKey) {
      await client.setPermissions(providerSessionId, settings.permissions);
      this.permissions.set(providerSessionId, permissionKey);
    }
  }

  async applyModel(client: OpenCodeApiClient, providerSessionId: string, model: OpenCodeModelRef): Promise<void> {
    const modelKey = JSON.stringify(model);
    if (this.models.get(providerSessionId) === modelKey) {
      return;
    }
    await client.switchModel(providerSessionId, model);
    this.models.set(providerSessionId, modelKey);
  }

  /**
   * Gives the session a Bot's instructions, or takes them away with null.
   *
   * A session this process has not seen yet may still carry the instructions
   * of a Bot that was deleted since, so the first null is sent as well; an
   * engine that has no instructions endpoint has nothing to take away.
   */
  async applyInstructions(client: OpenCodeApiClient, providerSessionId: string, text: string | null): Promise<void> {
    if (this.instructions.get(providerSessionId) === text) {
      return;
    }
    if (text !== null) {
      await client.putInstruction(providerSessionId, BOT_INSTRUCTION_KEY, text);
    } else {
      try {
        await client.removeInstruction(providerSessionId, BOT_INSTRUCTION_KEY);
      } catch (error) {
        if (!isMissingOpenCodeRoute(error)) {
          throw error;
        }
      }
    }
    this.instructions.set(providerSessionId, text);
  }

  /** Notes that a session was just created, so nothing has to be taken away from it. */
  noteCreated(providerSessionId: string): void {
    this.instructions.set(providerSessionId, null);
  }

  reset(): void {
    this.agents.clear();
    this.permissions.clear();
    this.models.clear();
    this.instructions.clear();
  }
}
