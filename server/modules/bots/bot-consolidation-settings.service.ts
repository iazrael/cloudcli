/**
 * Persistent global engine override settings for background Bot memory consolidation
 * (`app_config` key `bot_consolidation_settings`).
 *
 * When `mode === 'custom'`, background memory extraction across all Bots uses the
 * configured Coordinator provider, model, and effort instead of each Bot's own
 * foreground engine. When `mode === 'bot_default'` (or unconfigured), each Bot
 * falls back to its own `defaultProvider` / `defaultModel` / `defaultEffort`.
 *
 * Consumers: `bot-agent-extractor.service.ts`, `bots.routes.ts`, and backend tests.
 */

import { assertProviderNotRetired, isRetiredProvider } from '@/shared/index.js';
import { appConfigDb } from '@/modules/database/index.js';
import type {
  BotConsolidationEngineMode,
  BotConsolidationSettingsView,
  BotCoordinatorProvider,
  UpdateBotConsolidationSettingsInput,
} from '@/shared/types.js';
import { AppError, getErrorCode } from '@/shared/utils.js';

import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

const SETTINGS_KEY = 'bot_consolidation_settings';
const VALID_PROVIDERS: ReadonlySet<BotCoordinatorProvider> = new Set(BOT_COORDINATOR_PROVIDERS);

const DEFAULT_SETTINGS: BotConsolidationSettingsView = {
  mode: 'bot_default',
  provider: null,
  model: null,
  effort: null,
};

type StoredConsolidationSettings = {
  mode: BotConsolidationEngineMode;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
};

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isCoordinatorProvider(value: unknown): value is BotCoordinatorProvider {
  return typeof value === 'string' && VALID_PROVIDERS.has(value as BotCoordinatorProvider);
}

function readStoredSettings(): StoredConsolidationSettings | null {
  let raw: string | null = null;
  try {
    raw = appConfigDb.get(SETTINGS_KEY);
  } catch (error) {
    console.warn('[BotConsolidation] Cannot read engine settings, using Bot defaults.', getErrorCode(error));
    return null;
  }
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed?.mode === 'bot_default') return { ...DEFAULT_SETTINGS };
    // The old id is not an active coordinator. Never reinterpret an explicitly retired
    // override as permission to send a background job to the Bot's default provider.
    if (parsed?.mode === 'custom' && isRetiredProvider(parsed.provider)) assertProviderNotRetired(parsed.provider);
    if (parsed?.mode !== 'custom' || !isCoordinatorProvider(parsed.provider)) {
      console.warn('[BotConsolidation] Invalid engine settings, using Bot defaults.');
      return null;
    }
    return {
      mode: 'custom',
      provider: parsed.provider,
      model: normalizeOptionalString(parsed.model),
      effort: normalizeOptionalString(parsed.effort),
    };
  } catch (error) {
    if (getErrorCode(error) === 'PROVIDER_RETIRED') throw error;
    console.warn('[BotConsolidation] Invalid settings JSON, using Bot defaults.');
    return null;
  }
}

/**
 * Returns the effective global Bot consolidation engine configuration.
 * Consumers: `bot-agent-extractor.service.ts`, `bots.routes.ts`, and tests.
 */
export function getBotConsolidationSettingsView(): BotConsolidationSettingsView {
  return readStoredSettings() ?? { ...DEFAULT_SETTINGS };
}

/**
 * Validates and persists global Bot consolidation engine settings in `app_config`.
 * Consumers: `bots.routes.ts` and tests.
 */
export function updateBotConsolidationSettings(
  input: UpdateBotConsolidationSettingsInput,
): BotConsolidationSettingsView {
  if (input.mode === 'bot_default') {
    appConfigDb.remove(SETTINGS_KEY);
    return { ...DEFAULT_SETTINGS };
  }

  assertProviderNotRetired(input.provider);
  if (!isCoordinatorProvider(input.provider)) {
    throw new AppError(`A valid provider (${BOT_COORDINATOR_PROVIDERS.join(', ')}) is required in custom mode.`, {
      code: 'INVALID_BOT_CONSOLIDATION_SETTINGS',
      statusCode: 400,
    });
  }

  const next: StoredConsolidationSettings = {
    mode: 'custom',
    provider: input.provider,
    model: normalizeOptionalString(input.model),
    effort: normalizeOptionalString(input.effort),
  };

  appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));
  return { ...next };
}

/**
 * Clears any saved global Bot consolidation override so Bots follow their own engine.
 * Consumers: `bots.routes.ts` and tests.
 */
export function resetBotConsolidationSettings(): BotConsolidationSettingsView {
  appConfigDb.remove(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS };
}
