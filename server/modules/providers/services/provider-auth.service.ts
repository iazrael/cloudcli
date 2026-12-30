import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { LLMProvider, ProviderAuthStatus } from '@/shared/types.js';

export const providerAuthService = {
  /** Settings may request slower CLI metadata without changing the login decision. */
  async getAccountDetails(providerName: string) {
    const { auth } = providerRegistry.resolveProvider(providerName);
    if (!auth.getAccountDetails) return {};
    try {
      return await auth.getAccountDetails();
    } catch {
      // CLI errors may include stdout containing private account information.
      console.warn('[Providers] Account details unavailable for', providerName);
      return {};
    }
  },

  /**
   * Resolves a provider and returns its installation/authentication status.
   */
  async getProviderAuthStatus(providerName: string): Promise<ProviderAuthStatus> {
    const provider = providerRegistry.resolveProvider(providerName);
    return provider.auth.getStatus();
  },

  /**
   * Returns whether a provider runtime appears installed.
   * Falls back to true if status lookup itself fails so callers preserve the
   * original runtime error instead of replacing it with a status-check failure.
   */
  async isProviderInstalled(providerName: LLMProvider): Promise<boolean> {
    try {
      const status = await this.getProviderAuthStatus(providerName);
      return status.installed;
    } catch {
      return true;
    }
  },
};
