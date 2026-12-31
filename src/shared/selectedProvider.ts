import { isRetiredProvider } from '@shared/protocol/chatEvents';
import { PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import type { LLMProvider } from '@/shared/types';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';
import { safeLocalStorage } from '@/shared/utils';

/**
 * The provider the user last chose, shared by chat, the shell, the git panel and
 * the project workspace.
 *
 * It was read from localStorage in six places with four different hand-rolled
 * readers — only one of which validated the stored string — and written from
 * three modules. Nothing published a same-tab change, so the git panel's reader
 * (which listens only for the cross-tab `storage` event) never saw a switch made
 * in its own tab.
 *
 * The value now lives in `auth.db` through the preference store, which notifies
 * its subscribers synchronously — including in the tab that wrote — so the
 * choice both reaches every reader at once and follows the user between devices.
 */

// The app-wide canonical provider set and order (see providerCatalogFallback).
const PROVIDERS: LLMProvider[] = [...PROVIDER_FALLBACK_ORDER];

const DEFAULT_PROVIDER: LLMProvider = 'claude';

export function readSelectedProvider(): LLMProvider {
  const stored = readUserPreference<string | null>('selectedProvider', null) ?? safeLocalStorage.getItem('selected-provider');
  // Sticky retired IDs must not silently launch an unrelated provider.
  if (isRetiredProvider(stored)) return stored;
  return PROVIDERS.includes(stored as LLMProvider) ? (stored as LLMProvider) : DEFAULT_PROVIDER;
}

export function writeSelectedProvider(provider: LLMProvider): void {
  if (!isRetiredProvider(provider)) writeUserPreference('selectedProvider', provider);
}
