import { AntigravityProvider } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import { ClaudeProvider } from '@/modules/providers/list/claude/claude.provider.js';
import { CodexProvider } from '@/modules/providers/list/codex/codex.provider.js';
import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';
import { OpenCodeProvider } from '@/modules/providers/list/opencode/opencode.provider.js';
import { ZCodeProvider } from '@/modules/providers/list/zcode/zcode.provider.js';
import type { IProvider, IProviderSessions } from '@/shared/interfaces.js';
import type { ActiveLLMProvider } from '@/shared/types.js';
import { AppError, assertProviderNotRetired } from '@/shared/utils.js';

const providers: Record<ActiveLLMProvider, IProvider> = {
  claude: new ClaudeProvider(),
  codex: new CodexProvider(),
  opencode: new OpenCodeProvider(),
  zcode: new ZCodeProvider(),
  antigravity: new AntigravityProvider(),
};

const historicalCursorReader = new CursorSessionsProvider();

/**
 * Central registry for resolving concrete provider implementations by id.
 */
export const providerRegistry = {
  /** Transcript reads alone may resolve a retired provider; no runtime or mutation facet is exposed. */
  resolveHistoryReader(provider: string): Pick<IProviderSessions, 'fetchHistory' | 'attachSubagentTimelines' | 'listStorageRoots' | 'listSessionArtifactDirs'> {
    return provider === 'cursor' ? historicalCursorReader : providerRegistry.resolveProvider(provider).sessions;
  },

  listProviders(): IProvider[] {
    return Object.values(providers);
  },

  resolveProvider(provider: string): IProvider {
    assertProviderNotRetired(provider);
    const key = provider as ActiveLLMProvider;
    const resolvedProvider = Object.hasOwn(providers, key) ? providers[key] : undefined;
    if (!resolvedProvider) {
      throw new AppError(`Unsupported provider "${provider}".`, {
        code: 'UNSUPPORTED_PROVIDER',
        statusCode: 400,
      });
    }

    return resolvedProvider;
  },
};
