import { assertProviderNotRetired } from '@/shared/utils.js';
import type { ActiveLLMProvider, LLMProvider, ProviderCapabilities, ProviderMcpCapabilities } from '@/shared/types.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';

import { PROVIDER_CATALOG } from './provider-capabilities.catalog.js';

/**
 * Static, backend-owned description of what one provider integration supports.
 *
 * The frontend renders its composer UI (permission mode picker, image upload,
 * abort button, ...) purely from this shape, which is what keeps the frontend
 * free of per-provider conditionals. New provider features should be exposed
 * here instead of branching on the provider id in React components.
 */
export type { ProviderCapabilities } from '@/shared/types.js';

/**
 * Derives the capability matrix from the provider's registered facets instead
 * of restating it by hand: an optional facet's presence IS the capability.
 * `provider-capabilities.test.ts` pins the derived matrix to an explicit
 * baseline, so a facet added or removed surfaces as a reviewed test delta
 * rather than a silent capability change.
 *
 * - forking rides the optional `fork` facet (transcript branching).
 * - message editing rides `sessions.resolveEditAnchor` (the anchor lookup the
 *   edit flow needs; both integrations that have it also provide the rest).
 * - the token-usage endpoint rides `sessions.getTokenUsage`.
 * - account quota rides `auth.getQuota`, which is already how
 *   `provider-token-usage.service.ts` dispatches the request; spending a
 *   reset card rides `auth.consumeQuotaReset` the same way.
 * - the MCP block is the provider's own declaration, passed through verbatim.
 * - interactive permission prompts ride the runtime's optional `permissions`
 *   gateway (claude's SDK bridge; zcode's engine permission bridge).
 */
function deriveCapabilities(providerId: LLMProvider, provider: {
  fork?: unknown;
  runtime?: { permissions?: unknown; steer?: unknown; askSideQuestion?: unknown };
  auth?: { getQuota?: unknown; consumeQuotaReset?: unknown };
  sessions?: { resolveEditAnchor?: unknown; getTokenUsage?: unknown };
  mcp: { capabilities: ProviderMcpCapabilities };
}): ProviderCapabilities {
  assertProviderNotRetired(providerId);
  const catalog = PROVIDER_CATALOG[providerId];
  return {
    provider: providerId,
    permissionModes: [...catalog.permissionModes],
    defaultPermissionMode: catalog.defaultPermissionMode,
    supportsImages: catalog.supportsImages,
    supportsFiles: catalog.supportsFiles,
    supportsAbort: catalog.supportsAbort,
    supportsPermissionRequests: Boolean(provider.runtime?.permissions),
    supportsTokenUsage: typeof provider.sessions?.getTokenUsage === 'function',
    supportsQuota: typeof provider.auth?.getQuota === 'function',
    supportsQuotaReset: typeof provider.auth?.consumeQuotaReset === 'function',
    supportsEffort: catalog.supportsEffort,
    effortLevels: [...catalog.effortLevels],
    supportsSteering: typeof provider.runtime?.steer === 'function',
    // Upstream #1787: clearing context needs a history reader that can read a
    // transcript the session row no longer points at.
    supportsContextClearing: providerId === 'claude' || providerId === 'codex' || providerId === 'antigravity',
    supportsSideQuestions: typeof provider.runtime?.askSideQuestion === 'function',
    supportsMessageEditing: typeof provider.sessions?.resolveEditAnchor === 'function',
    supportsSessionForking: provider.fork !== undefined,
    supportsCompaction: catalog.supportsCompaction,
    supportsNativeScheduling: catalog.supportsNativeScheduling,
    mcp: provider.mcp.capabilities,
  };
}

/**
 * Application service exposing the provider capability matrix, derived once
 * at module load from the provider registry and the static catalog.
 */
export const providerCapabilitiesService = {
  getProviderCapabilities(provider: LLMProvider): ProviderCapabilities {
    assertProviderNotRetired(provider);
    return DERIVED_CAPABILITIES[provider];
  },

  /**
   * Returns the normalized lowercase slash commands recognized natively by the
   * given provider (static native CLI commands plus capability-derived `/compact`
   * and `/btw`). Consumed by WebSocket interactive voice validation.
   */
  getProviderNativeSlashCommands(provider: LLMProvider): readonly string[] {
    assertProviderNotRetired(provider);
    return DERIVED_NATIVE_SLASH_COMMANDS[provider];
  },

  listAllProviderCapabilities(): ProviderCapabilities[] {
    return Object.values(DERIVED_CAPABILITIES);
  },
};

const DERIVED_CAPABILITIES: Record<ActiveLLMProvider, ProviderCapabilities> = Object.fromEntries(
  providerRegistry.listProviders().map((provider) => [
    provider.id,
    deriveCapabilities(provider.id, provider),
  ]),
) as Record<ActiveLLMProvider, ProviderCapabilities>;

function deriveNativeSlashCommands(providerId: LLMProvider): readonly string[] {
  assertProviderNotRetired(providerId);
  const caps = DERIVED_CAPABILITIES[providerId];
  const commands = new Set<string>(
    PROVIDER_CATALOG[providerId].nativeSlashCommands.map((cmd) => cmd.toLowerCase()),
  );
  if (caps.supportsCompaction) commands.add('/compact');
  if (caps.supportsSideQuestions) commands.add('/btw');
  return [...commands].sort();
}

const DERIVED_NATIVE_SLASH_COMMANDS: Record<ActiveLLMProvider, readonly string[]> = Object.fromEntries(
  providerRegistry.listProviders().map((provider) => [
    provider.id,
    deriveNativeSlashCommands(provider.id),
  ]),
) as unknown as Record<ActiveLLMProvider, readonly string[]>;
