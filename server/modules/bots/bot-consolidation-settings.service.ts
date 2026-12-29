/**
 * Persistent global engine settings for background Bot tasks
 * (`app_config` key `bot_consolidation_settings`, preserved for backward compatibility).
 *
 * Provides:
 * - A top-level default background engine (`mode: 'bot_default' | 'custom'`).
 * - Optional per-task overrides (`overrides` for `consolidation`, `dream`, `agenda_check`,
 *   and `title_generation`), each defaulting to `follow_default`.
 * - A single unified resolver (`resolveBotBackgroundEngine`) consumed by all Bot background
 *   services so resolution precedence and effort caps stay consistent everywhere.
 *
 * Consumers: `bot-agent-extractor.service.ts`, `bot-memory-dream.service.ts`,
 * `bot-agenda.service.ts`, `bot-title-generator.service.ts`, `bots.routes.ts`, and backend tests.
 */

import { assertProviderNotRetired, isRetiredProvider } from '@/shared/index.js';
import { appConfigDb } from '@/modules/database/index.js';
import type {
  BotBackgroundTaskKind,
  BotBackgroundTaskOverride,
  BotBackgroundTaskOverrideInput,
  BotBackgroundTaskOverrideMode,
  BotBackgroundTaskOverrides,
  BotConsolidationEngineMode,
  BotConsolidationSettingsView,
  BotCoordinatorProvider,
  BotRecord,
  BotResolvedBackgroundEngine,
  UpdateBotConsolidationSettingsInput,
} from '@/shared/types.js';
import { AppError, getErrorCode } from '@/shared/utils.js';

import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

const SETTINGS_KEY = 'bot_consolidation_settings';
const VALID_PROVIDERS: ReadonlySet<BotCoordinatorProvider> = new Set(BOT_COORDINATOR_PROVIDERS);
const VALID_OVERRIDE_MODES: ReadonlySet<BotBackgroundTaskOverrideMode> = new Set([
  'follow_default',
  'bot_default',
  'custom',
]);

const BOT_BACKGROUND_TASK_KINDS: readonly BotBackgroundTaskKind[] = [
  'consolidation',
  'dream',
  'agenda_check',
  'title_generation',
] as const;

const HIGH_CONSOLIDATION_EFFORT_TIERS = new Set(['medium', 'high', 'xhigh', 'max']);
const HIGH_DREAM_EFFORT_TIERS = new Set(['high', 'xhigh', 'max']);

function createDefaultOverride(): BotBackgroundTaskOverride {
  return {
    mode: 'follow_default',
    provider: null,
    model: null,
    effort: null,
  };
}

function createDefaultOverrides(): BotBackgroundTaskOverrides {
  return {
    consolidation: createDefaultOverride(),
    dream: createDefaultOverride(),
    agenda_check: createDefaultOverride(),
    title_generation: createDefaultOverride(),
  };
}

function createDefaultSettings(): BotConsolidationSettingsView {
  return {
    mode: 'bot_default',
    provider: null,
    model: null,
    effort: null,
    overrides: createDefaultOverrides(),
  };
}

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

function parseStoredOverride(raw: unknown): BotBackgroundTaskOverride {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultOverride();
  }
  const record = raw as Record<string, unknown>;
  const rawMode = record.mode;
  if (typeof rawMode !== 'string' || !VALID_OVERRIDE_MODES.has(rawMode as BotBackgroundTaskOverrideMode)) {
    return createDefaultOverride();
  }
  const mode = rawMode as BotBackgroundTaskOverrideMode;
  if (mode !== 'custom') {
    return { mode, provider: null, model: null, effort: null };
  }
  assertProviderNotRetired(record.provider);
  if (!isCoordinatorProvider(record.provider)) {
    return createDefaultOverride();
  }
  return {
    mode: 'custom',
    provider: record.provider,
    model: normalizeOptionalString(record.model),
    effort: normalizeOptionalString(record.effort),
  };
}

function parseStoredOverrides(raw: unknown): BotBackgroundTaskOverrides {
  const defaults = createDefaultOverrides();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const record = raw as Record<string, unknown>;
  for (const kind of BOT_BACKGROUND_TASK_KINDS) {
    defaults[kind] = parseStoredOverride(record[kind]);
  }
  return defaults;
}

function hasAnyCustomOrBotDefaultOverride(overrides: BotBackgroundTaskOverrides): boolean {
  return BOT_BACKGROUND_TASK_KINDS.some((kind) => overrides[kind].mode !== 'follow_default');
}

function readStoredSettings(): BotConsolidationSettingsView | null {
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
    const overrides = parseStoredOverrides(parsed?.overrides);
    if (parsed?.mode === 'bot_default') {
      return {
        mode: 'bot_default',
        provider: null,
        model: null,
        effort: null,
        overrides,
      };
    }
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
      overrides,
    };
  } catch (error) {
    if (getErrorCode(error) === 'PROVIDER_RETIRED') throw error;
    console.warn('[BotConsolidation] Invalid settings JSON, using Bot defaults.');
    return null;
  }
}

function normalizeOverrideInput(
  kind: BotBackgroundTaskKind,
  input: BotBackgroundTaskOverrideInput | undefined,
): BotBackgroundTaskOverride {
  if (!input || input.mode === 'follow_default') {
    return createDefaultOverride();
  }
  if (input.mode === 'bot_default') {
    return { mode: 'bot_default', provider: null, model: null, effort: null };
  }

  assertProviderNotRetired(input.provider);
  if (!isCoordinatorProvider(input.provider)) {
    throw new AppError(
      `A valid provider (${BOT_COORDINATOR_PROVIDERS.join(', ')}) is required for custom ${kind} override.`,
      {
        code: 'INVALID_BOT_CONSOLIDATION_SETTINGS',
        statusCode: 400,
      },
    );
  }
  return {
    mode: 'custom',
    provider: input.provider,
    model: normalizeOptionalString(input.model),
    effort: normalizeOptionalString(input.effort),
  };
}

/**
 * Returns the effective global Bot background engine configuration.
 * Consumers: `bot-agent-extractor.service.ts`, `bot-memory-dream.service.ts`,
 * `bot-agenda.service.ts`, `bot-title-generator.service.ts`, `bots.routes.ts`, and tests.
 */
export function getBotConsolidationSettingsView(): BotConsolidationSettingsView {
  return readStoredSettings() ?? createDefaultSettings();
}

/**
 * Validates and persists global Bot background engine settings in `app_config`.
 * Consumers: `bots.routes.ts` and tests.
 */
export function updateBotConsolidationSettings(
  input: UpdateBotConsolidationSettingsInput,
): BotConsolidationSettingsView {
  const existing = readStoredSettings() ?? createDefaultSettings();
  const nextOverrides: BotBackgroundTaskOverrides = { ...existing.overrides };
  if (input.overrides !== undefined) {
    for (const kind of BOT_BACKGROUND_TASK_KINDS) {
      if (Object.prototype.hasOwnProperty.call(input.overrides, kind)) {
        nextOverrides[kind] = normalizeOverrideInput(kind, input.overrides[kind]);
      }
    }
  }

  let nextMode: BotConsolidationEngineMode = 'bot_default';
  let nextProvider: BotCoordinatorProvider | null = null;
  let nextModel: string | null = null;
  let nextEffort: string | null = null;

  if (input.mode === 'custom') {
    assertProviderNotRetired(input.provider);
    if (!isCoordinatorProvider(input.provider)) {
      throw new AppError(`A valid provider (${BOT_COORDINATOR_PROVIDERS.join(', ')}) is required in custom mode.`, {
        code: 'INVALID_BOT_CONSOLIDATION_SETTINGS',
        statusCode: 400,
      });
    }
    nextMode = 'custom';
    nextProvider = input.provider;
    nextModel = normalizeOptionalString(input.model);
    nextEffort = normalizeOptionalString(input.effort);
  }

  if (nextMode === 'bot_default' && !hasAnyCustomOrBotDefaultOverride(nextOverrides)) {
    appConfigDb.remove(SETTINGS_KEY);
    return createDefaultSettings();
  }

  const next: BotConsolidationSettingsView = {
    mode: nextMode,
    provider: nextProvider,
    model: nextModel,
    effort: nextEffort,
    overrides: nextOverrides,
  };

  appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));
  return {
    ...next,
    overrides: { ...next.overrides },
  };
}

/**
 * Clears any saved global Bot background engine settings and per-task overrides
 * so all Bots follow their own foreground engine.
 * Consumers: `bots.routes.ts` and tests.
 */
export function resetBotConsolidationSettings(): BotConsolidationSettingsView {
  appConfigDb.remove(SETTINGS_KEY);
  return createDefaultSettings();
}

function capEffortForBotDefault(
  taskKind: BotBackgroundTaskKind,
  provider: BotCoordinatorProvider,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = rawEffort?.trim() ?? '';
  const normalized = trimmed.toLowerCase();

  if (taskKind === 'title_generation') {
    return 'low';
  }
  if (taskKind === 'consolidation') {
    if (!normalized || normalized === 'default') {
      return provider === 'antigravity' ? 'low' : null;
    }
    return HIGH_CONSOLIDATION_EFFORT_TIERS.has(normalized) ? 'low' : trimmed;
  }
  if (taskKind === 'dream') {
    if (!normalized || normalized === 'default') {
      return provider === 'antigravity' ? 'medium' : null;
    }
    return HIGH_DREAM_EFFORT_TIERS.has(normalized) ? 'medium' : trimmed;
  }
  // `agenda_check` runs a read-only verification turn; keep the Bot's configured effort.
  return !normalized || normalized === 'default' ? null : trimmed;
}

function resolveEffortForExplicitTier(
  taskKind: BotBackgroundTaskKind,
  provider: BotCoordinatorProvider,
  rawEffort: string | null | undefined,
  fromGlobalDefault: boolean,
): string | null {
  const trimmed = rawEffort?.trim() ?? '';
  const normalized = trimmed.toLowerCase();

  if (taskKind === 'title_generation') {
    // Respect explicit effort set specifically on the `title_generation` override;
    // when inheriting the shared global default, keep titles lightweight at `low`.
    if (fromGlobalDefault || !normalized || normalized === 'default') {
      return 'low';
    }
    return trimmed;
  }

  if (normalized && normalized !== 'default') {
    return trimmed;
  }

  // No explicit effort configured: apply safe per-task default for Antigravity.
  if (taskKind === 'consolidation') {
    return provider === 'antigravity' ? 'low' : null;
  }
  if (taskKind === 'dream') {
    return provider === 'antigravity' ? 'medium' : null;
  }
  return null;
}

type BotPerTaskEngineOverride = {
  mode: 'follow_global' | 'follow_consolidation' | 'bot_default' | 'custom';
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
};

/**
 * Resolves the effective provider, model, and effort for any Bot background LLM task:
 * 1. Per-Bot override (for `dream` / `agenda_check`), if `custom` or `bot_default`.
 * 2. Global per-task override (`settings.overrides[taskKind]`), if `custom` or `bot_default`.
 * 3. Top-level global default background engine (`settings.mode === 'custom'`).
 * 4. Fallback to the Bot's own foreground `defaultProvider / defaultModel / defaultEffort`.
 *
 * Consumers: `bot-agent-extractor.service.ts`, `bot-memory-dream.service.ts`,
 * `bot-agenda.service.ts`, `bot-title-generator.service.ts`, and backend tests.
 */
export function resolveBotBackgroundEngine(options: {
  bot: Pick<BotRecord, 'defaultProvider' | 'defaultModel' | 'defaultEffort'>;
  taskKind: BotBackgroundTaskKind;
  perBot?: BotPerTaskEngineOverride | null;
  globalSettings?: BotConsolidationSettingsView;
}): BotResolvedBackgroundEngine {
  const { bot, taskKind, perBot } = options;
  const globalSettings = options.globalSettings ?? getBotConsolidationSettingsView();

  // 1. Per-Bot override
  if (perBot?.mode === 'custom' && perBot.provider) {
    return {
      provider: perBot.provider,
      model: normalizeOptionalString(perBot.model),
      effort: resolveEffortForExplicitTier(taskKind, perBot.provider, perBot.effort, false),
      source: 'bot_custom',
    };
  }
  if (perBot?.mode === 'bot_default') {
    return {
      provider: bot.defaultProvider,
      model: normalizeOptionalString(bot.defaultModel),
      effort: capEffortForBotDefault(taskKind, bot.defaultProvider, bot.defaultEffort),
      source: 'bot_default',
    };
  }

  // 2. Global per-task override
  const taskOverride = globalSettings.overrides?.[taskKind];
  if (taskOverride?.mode === 'custom' && taskOverride.provider) {
    return {
      provider: taskOverride.provider,
      model: normalizeOptionalString(taskOverride.model),
      effort: resolveEffortForExplicitTier(taskKind, taskOverride.provider, taskOverride.effort, false),
      source: 'global_override',
    };
  }
  if (taskOverride?.mode === 'bot_default') {
    return {
      provider: bot.defaultProvider,
      model: normalizeOptionalString(bot.defaultModel),
      effort: capEffortForBotDefault(taskKind, bot.defaultProvider, bot.defaultEffort),
      source: 'bot_default',
    };
  }

  // 3. Global top-level default background engine
  if (globalSettings.mode === 'custom' && globalSettings.provider) {
    return {
      provider: globalSettings.provider,
      model: normalizeOptionalString(globalSettings.model),
      effort: resolveEffortForExplicitTier(taskKind, globalSettings.provider, globalSettings.effort, true),
      source: 'global_default',
    };
  }

  // 4. Fallback to the Bot's own foreground engine
  return {
    provider: bot.defaultProvider,
    model: normalizeOptionalString(bot.defaultModel),
    effort: capEffortForBotDefault(taskKind, bot.defaultProvider, bot.defaultEffort),
    source: 'bot_default',
  };
}
