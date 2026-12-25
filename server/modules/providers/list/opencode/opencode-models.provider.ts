import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import {
  getOpenCodeDataDir,
  parseOpenCodeJsonc,
  readOpenCodeConfiguredModels,
  readOpenCodeConfigs,
  type OpenCodeConfiguredModel,
  type OpenCodeConfigSource,
} from '@/modules/providers/list/opencode/opencode-config.js';
import { readLocalModelCatalog } from '@/modules/providers/services/model-context-window.service.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  createStaleWhileRefreshValue,
  readObjectRecord,
  readOptionalString,
  stripAnsiSequences,
  type StaleWhileRefreshValue,
} from '@/shared/utils.js';

import {
  getOpenCodeDatabasePath,
  resolveOpenCodeSessionTableName,
} from './opencode-data-root.js';
import { tryResolveOpenCodeEnginePath } from './opencode-engine-path.js';

/**
 * Curated OpenCode catalog shipped as immutable CloudCLI defaults.
 *
 * OpenCode routes by `<providerID>/<modelID>`, so this list mirrors the
 * providers `opencode models --verbose` reports: the OpenCode Zen gateway, the
 * OpenCode Go subscription gateway, and the Anthropic and OpenAI providers
 * OpenCode can address directly with the user's own credentials.
 */
/**
 * Static anchor catalog for OpenCode.
 *
 * The real catalog is the account-scoped list `opencode models` reports at
 * runtime; these two entries only stand in when that probe is unavailable
 * (CLI missing, failing, or answering empty) and anchor the shared capability
 * catalogs' default model. Model ids churn with OpenCode's console lineup, so
 * this list is deliberately tiny: every entry here is a maintenance liability,
 * not a feature. The Go anchor additionally carries the effort variants a
 * dynamic option cannot know. Unknown dynamic ids are synthesized on the fly
 * by buildOpenCodeModelOption, which reuses an entry's display metadata on
 * match.
 */
export const OPENCODE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'opencode/gpt-5.6-terra', label: 'GPT 5.6 Terra', description: 'OpenCode Zen' },
    {
      value: 'opencode-go/glm-5.3',
      label: 'GLM 5.3',
      description: 'OpenCode Go',
      effort: {
        values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    },
  ],
  DEFAULT: 'opencode/gpt-5.6-terra',
};

/** Global OpenCode config files, in the order the CLI loads them. */

/** Provider API keys OpenCode reads straight from the environment. */
const OPENCODE_ENV_PROVIDER_IDS: Record<string, string> = {
  OPENCODE_API_KEY: 'opencode',
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
};

const readOpenCodeJsonFile = async (filePath: string): Promise<Record<string, unknown> | null> => {
  try {
    // Ported from upstream #1783: JSONC (comments, trailing commas) parses too,
    // so a v2 config file is no longer silently skipped.
    return parseOpenCodeJsonc(await readFile(filePath, 'utf8'));
  } catch {
    // Missing, unreadable, or malformed files simply contribute nothing; the
    // auth store is the authoritative source below.
    return null;
  }
};

/**
 * Reads the upstream provider ids OpenCode v2 records in its shared database.
 *
 * OpenCode v2 stores one `credential` row per connected integration and no
 * longer writes the v1-era auth.json, so without this sweep a v2 install
 * contributes no provider ids at all and the picker offers models the CLI
 * cannot route. Only active rows count — rotating a login deactivates the
 * replaced row. A missing database or an older layout without the credential
 * table contributes nothing.
 */
const readDatabaseCredentialProviderIds = (): Set<string> => {
  const providerIds = new Set<string>();
  try {
    const db = new Database(getOpenCodeDatabasePath(), { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare(
        'SELECT integration_id FROM credential WHERE active = 1 AND integration_id IS NOT NULL',
      ).all() as Array<{ integration_id?: string | null }>;
      for (const row of rows) {
        const integrationId = row.integration_id?.trim();
        if (integrationId) {
          providerIds.add(integrationId);
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // Contributes nothing, mirroring the missing-auth.json handling.
  }
  return providerIds;
};

/**
 * Lists the upstream providers this OpenCode install can actually route to.
 *
 * OpenCode resolves `<providerID>/<modelID>` against the providers the user has
 * connected, and rejects anything else outright - `Model
 * opencode/claude-sonnet-4-6 is not valid` is what a run gets for asking for an
 * OpenCode Zen model on a machine that only has an Anthropic key. The curated
 * catalog spans every provider OpenCode can address, so it has to be narrowed
 * to this machine's providers before it reaches the model picker.
 *
 * Returns null when nothing can be read, so the caller keeps the full catalog
 * rather than leaving the picker empty. Providers declared only in a
 * project-level `opencode.json` are not visible here; the null fallback and the
 * env-key sweep keep those installs on the full list.
 */
const readConnectedOpenCodeProviderIds = async (): Promise<Set<string> | null> => {
  const providerIds = new Set<string>();

  for (const providerId of readDatabaseCredentialProviderIds()) {
    providerIds.add(providerId);
  }

  const auth = await readOpenCodeJsonFile(path.join(getOpenCodeDataDir(), 'auth.json'));
  for (const [providerId, credential] of Object.entries(auth ?? {})) {
    if (readObjectRecord(credential)) {
      providerIds.add(providerId);
    }
  }

  // Ported from upstream #1783: the global configs (XDG-aware, plus
  // OPENCODE_CONFIG_DIR / OPENCODE_CONFIG / OPENCODE_CONFIG_CONTENT) are read
  // JSONC-tolerantly, and providers under both the v1 `provider` and the v2
  // `providers` key count as declared.
  for (const { config } of await readOpenCodeConfigs()) {
    for (const sectionKey of ['provider', 'providers'] as const) {
      for (const providerId of Object.keys(readObjectRecord(config?.[sectionKey]) ?? {})) {
        providerIds.add(providerId);
      }
    }
  }

  for (const [envKey, providerId] of Object.entries(OPENCODE_ENV_PROVIDER_IDS)) {
    if (readOptionalString(process.env[envKey])) {
      providerIds.add(providerId);
    }
  }

  return providerIds.size > 0 ? providerIds : null;
};

/**
 * Narrows the curated catalog to the providers OpenCode can route to.
 *
 * The default has to move with the list: leaving it on an OpenCode Zen model
 * would hand every new session a model the CLI refuses to run.
 */
const filterOpenCodeModelsByProvider = (
  definition: ProviderModelsDefinition,
  connectedProviderIds: Set<string> | null,
): ProviderModelsDefinition => {
  if (!connectedProviderIds) {
    return definition;
  }

  const options = definition.OPTIONS.filter(
    (option) => connectedProviderIds.has(option.value.split('/')[0]),
  );
  if (options.length === 0) {
    return definition;
  }

  return {
    ...definition,
    OPTIONS: options,
    DEFAULT: options.some((option) => option.value === definition.DEFAULT)
      ? definition.DEFAULT
      : options[0].value,
  };
};

const execFileAsync = promisify(execFile);

/** `opencode models` answers in ~100ms via the background service; a hung CLI must not pin the models endpoint. */
const OPENCODE_MODELS_PROBE_TIMEOUT_MS = 5000;

/** `<providerID>/<modelID>` as printed by `opencode models`; looser ids would never run anyway. */
const OPENCODE_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;

/** Brand spellings the capitalized fallback label must not mangle. */
const OPENCODE_LABEL_ACRONYMS: Record<string, string> = {
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  glm: 'GLM',
  gpt: 'GPT',
  mimo: 'MiMo',
  openai: 'OpenAI',
};

const humanizeOpenCodeModelLabel = (modelId: string): string => (
  modelId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((token) => OPENCODE_LABEL_ACRONYMS[token.toLowerCase()] ?? (
      token.charAt(0).toUpperCase() + token.slice(1)
    ))
    .join(' ')
);

/** Gateway display names for OpenCode's own provider families; other families route directly. */
const OPENCODE_FAMILY_DESCRIPTIONS: Record<string, string> = {
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
};

type OpenCodeCatalogModelEntry = {
  name?: string;
  /** models.dev window fields, in tokens — the usage denominator's source. */
  limit?: { context?: number; output?: number };
  /** v2.2 layout: effort tiers live under `capabilities.reasoning.effort`. */
  capabilities?: { reasoning?: { supported?: boolean; effort?: unknown[] } };
  /** Pre-v2.2 layout. */
  reasoning_options?: Array<{ type?: string; values?: string[] }>;
  /** v2.5.1+ layout: reasoning variants live under `variants: [{ id, settings }]`. */
  variants?: unknown;
};

const readOpenCodeCatalogVariantIds = (variants: unknown): string[] => {
  const ids: string[] = [];
  for (const variant of Array.isArray(variants) ? variants : Object.keys(readObjectRecord(variants) ?? {})) {
    const id = typeof variant === 'string'
      ? variant.trim()
      : readOptionalString(readObjectRecord(variant)?.id)?.trim();
    if (id && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
};

/**
 * Reads the models.dev catalog OpenCode caches in its database and maps
 * `<family>/<modelId>` to the display name and reasoning-effort values it
 * records for each model.
 *
 * This is where the reasoning-variant data lives in v2 — `opencode models`
 * prints ids only, but this catalog carries the effort tiers per model and
 * is refreshed by the CLI itself. The shared model-context-window service
 * owns the database read (and its mtime cache); this adapter only views the
 * entries through its own record shape.
 */
const readOpenCodeCatalogEntries = (): Map<string, OpenCodeCatalogModelEntry> => {
  const entries = new Map<string, OpenCodeCatalogModelEntry>();
  for (const [key, record] of readLocalModelCatalog()) {
    entries.set(key, record as OpenCodeCatalogModelEntry);
  }
  return entries;
};

export const DEFAULT_OPENCODE_CONTEXT_WINDOW = 200_000;

/**
 * Reads the context window one model declares (`limit.context`, in tokens):
 * the user's OpenCode config first — it overrides models.dev in the engine
 * too, and is the only source for a custom model — then the cached
 * models.dev catalog.
 *
 * Consumers: the OpenCode sessions provider (readOpenCodeSessionContextWindow)
 * and opencode-runtime (the token budget denominator for the composer usage bar).
 * Returns null when neither source knows the model — callers fall back to
 * DEFAULT_OPENCODE_CONTEXT_WINDOW.
 */
export function readOpenCodeModelContextLimit(modelRef: { providerID: string; id: string }): number | null {
  const key = `${modelRef.providerID}/${modelRef.id}`;
  const configuredLimit = readOpenCodeConfiguredModels().get(key)?.contextLimit;
  if (configuredLimit) {
    return configuredLimit;
  }
  const record = readOpenCodeCatalogEntries().get(key);
  const context = Number(readObjectRecord(record?.limit)?.context);
  return Number.isFinite(context) && context > 0 ? context : null;
}

/**
 * Effort values for one model: the config's `capabilities.reasoning.effort`
 * tiers (which override the catalog's, as config overrides models.dev in the
 * engine) or else the catalog's, then the config's `variants`. As in the
 * engine, a config entry adds a variant and `disabled: true` removes one,
 * including a base tier.
 */
const resolveOpenCodeCatalogEffortValues = (
  catalogEntry: OpenCodeCatalogModelEntry | undefined,
): unknown[] => {
  const reasoning = catalogEntry?.capabilities?.reasoning;
  if (reasoning?.supported === false) {
    return [];
  }
  if (Array.isArray(reasoning?.effort)) {
    return reasoning.effort;
  }
  const legacyEffortValues = (catalogEntry?.reasoning_options ?? [])
    .find((option) => option?.type === 'effort')?.values;
  if (Array.isArray(legacyEffortValues) && legacyEffortValues.length > 0) {
    return legacyEffortValues;
  }
  return readOpenCodeCatalogVariantIds(catalogEntry?.variants);
};

const resolveOpenCodeEffortValues = (
  catalogEntry: OpenCodeCatalogModelEntry | undefined,
  configuredModel: OpenCodeConfiguredModel | undefined,
): string[] => {
  const rawEffortValues = configuredModel?.effortTiers ?? resolveOpenCodeCatalogEffortValues(catalogEntry);
  const effortValues = rawEffortValues.filter((entry): entry is string => typeof entry === 'string');

  const configuredVariants = configuredModel?.variants ?? new Map<string, boolean>();
  const merged = effortValues.filter((value) => configuredVariants.get(value) !== false);
  for (const [variant, enabled] of configuredVariants) {
    if (enabled && !merged.includes(variant)) {
      merged.push(variant);
    }
  }
  return merged;
};

const buildOpenCodeModelOption = (
  value: string,
  catalogEntries: Map<string, OpenCodeCatalogModelEntry> = new Map(),
  configuredModels: Map<string, OpenCodeConfiguredModel> = new Map(),
): ProviderModelOption => {
  const curated = OPENCODE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);
  const familyId = value.slice(0, value.indexOf('/'));
  const modelId = value.slice(value.indexOf('/') + 1);
  // Direct-connect families (anthropic/openai/...) are labeled with their own
  // name — stamping them "OpenCode Zen" would misrepresent where the run goes.
  const gateway = OPENCODE_FAMILY_DESCRIPTIONS[familyId] ?? humanizeOpenCodeModelLabel(familyId);
  const catalogEntry = catalogEntries.get(value);
  // A model the user declared in their OpenCode config: its name, like its
  // variants, overrides models.dev (the engine merges them the same way).
  const configuredModel = configuredModels.get(value);
  if (curated && !catalogEntry && !configuredModel) {
    return curated;
  }

  const effortValues = resolveOpenCodeEffortValues(catalogEntry, configuredModel);

  return {
    value,
    label: configuredModel?.name || catalogEntry?.name?.trim() || curated?.label || humanizeOpenCodeModelLabel(modelId),
    description: curated?.description ?? (modelId.endsWith('-free') && familyId.startsWith('opencode')
      ? `${gateway} · Free`
      : gateway),
    ...(effortValues.length > 0
      ? { effort: { values: effortValues.map((effortValue) => ({ value: effortValue })) } }
      : {}),
  };
};

/** How far back to look for a session whose model the account can still run. */
const RECENT_SESSION_MODEL_LIMIT = 50;

/**
 * Models of the user's latest OpenCode sessions, newest first. Subagent
 * sessions are left out: their model is the agent's choice, not the user's.
 */
const readRecentOpenCodeSessionModels = (): string[] => {
  try {
    const db = new Database(getOpenCodeDatabasePath(), { readonly: true, fileMustExist: true });
    try {
      const table = resolveOpenCodeSessionTableName(db);
      if (!table) {
        return [];
      }
      const rows = db.prepare(`
        SELECT model FROM ${table}
        WHERE parent_id IS NULL AND model IS NOT NULL
        ORDER BY COALESCE(time_updated, time_created, 0) DESC
        LIMIT ?
      `).all(RECENT_SESSION_MODEL_LIMIT) as Array<{ model: unknown }>;
      return rows.flatMap((row) => parseOpenCodeSessionModelValue(row.model)?.model ?? []);
    } finally {
      db.close();
    }
  } catch {
    console.warn('[OpenCode] Recent model history unavailable.');
    // No database, or a layout without these columns: there is no history to use.
    return [];
  }
};

/**
 * Replaces the `{env:NAME}` references in a configured model id, as the engine
 * does; null when a variable is unset or empty, because what remains then names
 * no model. Only ever given the config's `model`: credentials are not expanded.
 */
const resolveConfiguredModelId = (modelId: string): string | null => {
  let unresolved = false;
  const resolved = modelId.replace(/\{env:([^}]+)\}/g, (_reference, name: string) => {
    const value = process.env[name.trim()]?.trim();
    unresolved ||= !value;
    return value ?? '';
  });
  return unresolved ? null : resolved;
};

/**
 * Models that say what this user wants by default, best first: `model` from
 * their OpenCode config (later sources override earlier ones, as in the
 * engine), then what their latest sessions ran on.
 */
const readPreferredOpenCodeModels = (configs: OpenCodeConfigSource[]): string[] => {
  const configured = configs.flatMap(({ config }) => {
    const model = parseOpenCodeSessionModelValue(config.model)?.model;
    // The short form may carry a reasoning variant: `provider/model#high`.
    return (model && resolveConfiguredModelId(model)?.split('#')[0]) || [];
  });
  return [...configured.slice(-1), ...readRecentOpenCodeSessionModels()];
};

/**
 * Builds the account-scoped catalog from the ids `opencode models` reported.
 *
 * The default is what a run gets when nobody names a model (an Agent API call,
 * an orchestration worker, a new Bot), so it follows the user's own choices
 * first and the curated anchor second. The first reported model is only the
 * last resort: the CLI sorts by name, so it can be any kind of model. Every
 * candidate must be in the reported list, so the default is never a model the
 * CLI would refuse to run.
 */
const buildAccountScopedOpenCodeCatalog = (
  modelIds: string[],
  catalogEntries: Map<string, OpenCodeCatalogModelEntry>,
  configuredModels: Map<string, OpenCodeConfiguredModel>,
  preferredModelIds: string[],
): ProviderModelsDefinition => {
  const options = modelIds.map(
    (modelId) => buildOpenCodeModelOption(modelId, catalogEntries, configuredModels),
  );
  return {
    OPTIONS: options,
    DEFAULT: [...preferredModelIds, OPENCODE_PREDEFINED_MODELS.DEFAULT]
      .find((modelId) => modelIds.includes(modelId)) ?? modelIds[0],
  };
};

/**
 * Runs `opencode models` and returns the `<providerID>/<modelID>` ids it
 * reports, deduplicated in output order.
 *
 * This is the account's own model list — the console entitlements — so it is
 * strictly narrower and fresher than the anchor catalog. Any failure
 * (missing CLI, non-zero exit, timeout, empty output) returns empty so the
 * caller falls back to the curated catalog. The executable override follows
 * the CLAUDE_CLI_PATH / CLOUDCLI_ZCODE_ENGINE precedent and is read per call
 * so tests can install a fake after import; without an override the shared
 * engine-path resolver supplies the binary (platform install locations
 * included, which matters under pm2 where PATH may lack Homebrew).
 */
const readOpenCodeCliModelIds = async (): Promise<string[]> => {
  const executable = process.env.CLOUDCLI_OPENCODE_CLI?.trim() || tryResolveOpenCodeEnginePath() || 'opencode';
  try {
    const { stdout } = await execFileAsync(executable, ['models'], {
      timeout: OPENCODE_MODELS_PROBE_TIMEOUT_MS,
      // Otherwise the probe flashes a console window on Windows.
      windowsHide: true,
    });

    const modelIds: string[] = [];
    for (const line of stripAnsiSequences(stdout).split(/\r?\n/)) {
      const modelId = line.trim();
      if (modelId && OPENCODE_MODEL_ID_PATTERN.test(modelId) && !modelIds.includes(modelId)) {
        modelIds.push(modelId);
      }
    }
    return modelIds;
  } catch {
    return [];
  }
};

/** A provider/model id plus the reasoning variant the engine stored beside it. */
type OpenCodeSessionModel = {
  model: string;
  variant: string | null;
};

const parseOpenCodeSessionModelValue = (rawModel: unknown): OpenCodeSessionModel | null => {
  if (typeof rawModel === 'string') {
    const trimmed = rawModel.trim();
    if (!trimmed) {
      return null;
    }

    try {
      return parseOpenCodeSessionModelValue(JSON.parse(trimmed));
    } catch {
      return { model: trimmed, variant: null };
    }
  }

  const record = readObjectRecord(rawModel);
  if (!record) {
    return null;
  }

  const modelId = readOptionalString(record.id)
    ?? readOptionalString(record.model)
    ?? readOptionalString(record.name)
    ?? readOptionalString(record.value);
  if (!modelId) {
    return null;
  }

  // OpenCode persists the provider and model id in separate fields (for
  // example {"id":"z-ai/glm-5.3-flash","providerID":"openrouter"}), and its
  // CLI's `--model` flag only accepts the composed `<providerID>/<modelID>`
  // form. Compose it here so a resumed session resolves the same model
  // instead of failing with an unknown-model error.
  const providerId = readOptionalString(record.providerID)
    ?? readOptionalString(record.providerId);
  const model = providerId && !modelId.startsWith(`${providerId}/`)
    ? `${providerId}/${modelId}`
    : modelId;

  // The same object carries the reasoning effort as `variant`; dropping it
  // would make the composer show the browser's default for a session that
  // actually ran at `max`.
  return {
    model,
    variant: readOptionalString(record.variant) ?? null,
  };
};

/** One catalog read: the account catalog when the CLI answered, else the anchor fallback. */
type OpenCodeCatalogLoad = { models: ProviderModelsDefinition; fromCli: boolean };

/** Reads the account-scoped catalog, or the anchor fallback when the CLI reports nothing. */
const loadOpenCodeCatalog = async (): Promise<OpenCodeCatalogLoad> => {
  // `opencode models` reports exactly the models the logged-in account can
  // route — narrower and fresher than the anchor catalog, which only
  // covers the fallback path (CLI missing, failing, or answering empty).
  const cliModelIds = await readOpenCodeCliModelIds();
  if (cliModelIds.length > 0) {
    const configs = await readOpenCodeConfigs();
    return {
      models: buildAccountScopedOpenCodeCatalog(
        cliModelIds,
        readOpenCodeCatalogEntries(),
        readOpenCodeConfiguredModels(configs),
        readPreferredOpenCodeModels(configs),
      ),
      fromCli: true,
    };
  }

  return {
    models: filterOpenCodeModelsByProvider(OPENCODE_PREDEFINED_MODELS, await readConnectedOpenCodeProviderIds()),
    fromCli: false,
  };
};

/** Provider registry model adapter for OpenCode account models and session metadata. */
export class OpenCodeProviderModels implements IProviderModels {
  /**
   * Every turn reads the catalog before starting, and `opencode models` takes
   * a second or more, so only the first read waits on it; an expired catalog
   * keeps serving while it is re-read. Kept fresh for a minute, so a provider
   * connected to the account shows up soon; the anchor fallback for ten
   * seconds, so a CLI that was briefly unavailable is asked again quickly.
   */
  private readonly catalog: StaleWhileRefreshValue<OpenCodeCatalogLoad>;

  /** @param load Catalog reader; defaults to the real `opencode models` probe. */
  constructor(load: () => Promise<OpenCodeCatalogLoad> = loadOpenCodeCatalog) {
    this.catalog = createStaleWhileRefreshValue<OpenCodeCatalogLoad>({
      load,
      ttlMs: (loaded) => (loaded.fromCli ? 60_000 : 10_000),
      // The load falls back instead of rejecting; this only covers a bug in it.
      failureRetryMs: 10_000,
      onRefreshError: (error) => console.error('[OpenCode] Model catalog refresh failed:', error),
    });
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return (await this.catalog.get()).models;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    // OpenCode's `session` table is keyed by its own session id, so the stable
    // app id has to be translated first; sessions discovered on disk store the
    // provider id in both columns and resolve to themselves.
    const appSession = sessionsDb.getSessionById(sessionId);
    const providerSessionId = appSession?.provider_session_id ?? sessionId;

    try {
      const dbPath = getOpenCodeDatabasePath();
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });

      try {
        const table = resolveOpenCodeSessionTableName(db);
        const row = table
          ? db.prepare(`
              SELECT
                s.id AS sessionId,
                s.model AS model,
                s.agent AS agent,
                s.directory AS directory,
                s.time_updated AS timeUpdated,
                s.time_created AS timeCreated
              FROM ${table} s
              WHERE s.id = ?
              ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC
              LIMIT 1
            `).get(providerSessionId) as {
              sessionId?: string;
              model?: unknown;
              agent?: string | null;
              directory?: string | null;
              timeUpdated?: number | null;
              timeCreated?: number | null;
            } | undefined
          : undefined;

        const parsed = parseOpenCodeSessionModelValue(row?.model);
        if (parsed) {
          // The engine records the reasoning variant beside the model. A row
          // that never learned it (an Agent API run, or a session started in
          // the CLI) gets it back-filled so the composer opens on what the
          // session actually runs with, and a later resume keeps it. The app's
          // own recorded choice always wins, so only an empty effort is filled.
          if (appSession && !appSession.effort && parsed.variant) {
            try {
              sessionsDb.setSessionEffort(sessionId, parsed.variant);
            } catch {
              // A read-only or busy index must not hide the model the session
              // runs with; the returned effort still reaches the composer.
            }
          }
          return {
            model: parsed.model,
            effort: parsed.variant,
          };
        }
      } finally {
        db.close();
      }
    } catch {
      // Fall through to the curated default when OpenCode session lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
