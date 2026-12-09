import { constants as fsConstants, readFileSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  readObjectRecord,
  readOptionalString,
  stripJsonComments,
  stripTrailingCommas,
} from '@/shared/utils.js';

/** Global OpenCode config files, in the order the CLI loads them. */
const OPENCODE_CONFIG_FILES = ['config.json', 'opencode.json', 'opencode.jsonc'];

/** Config files OpenCode reads from `OPENCODE_CONFIG_DIR`. */
const OPENCODE_DIR_CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];

/** v1 declares providers under `provider`, v2 under `providers`. */
const PROVIDER_SECTION_KEYS = ['provider', 'providers'] as const;

/** v2 keeps the key in `settings`, v1 in `options`. */
const API_KEY_SECTION_KEYS = ['settings', 'options'];

const WHOLE_ENV_TOKEN = /^\{env:([^}]+)\}$/;
const WHOLE_FILE_TOKEN = /^\{file:([^}]+)\}$/;

export type OpenCodeConfigSource = {
  config: Record<string, unknown>;
  /** Directory relative `{file:}` paths resolve against; null for inline config. */
  sourceDir: string | null;
};

export type OpenCodeFileCredential = { kind: 'file'; path: string; sourceDir: string | null };

/** What a provider's `apiKey` points at. The key itself is never carried. */
export type OpenCodeCredential =
  | { kind: 'none' }
  | { kind: 'literal' }
  | { kind: 'env'; name: string }
  | OpenCodeFileCredential;

export type OpenCodeConfiguredProvider = {
  id: string;
  section: (typeof PROVIDER_SECTION_KEYS)[number];
  credential: OpenCodeCredential;
};

const NO_CREDENTIAL: OpenCodeCredential = { kind: 'none' };

/** OpenCode accepts JSONC in its config files and inline config. */
export const parseOpenCodeJsonc = (content: string): Record<string, unknown> | null => {
  try {
    return readObjectRecord(JSON.parse(stripTrailingCommas(stripJsonComments(content))));
  } catch {
    return null;
  }
};

const readConfigFile = async (
  filePath: string,
): Promise<OpenCodeConfigSource | null> => {
  try {
    const config = parseOpenCodeJsonc(await readFile(filePath, 'utf8'));
    return config ? { config, sourceDir: path.dirname(filePath) } : null;
  } catch {
    // A missing or unreadable file contributes nothing.
    return null;
  }
};

/** An XDG base directory, falling back to its default under the home directory. */
const readXdgDir = (envKey: string, ...fallback: string[]): string =>
  readOptionalString(process.env[envKey]) ?? path.join(os.homedir(), ...fallback);

/** OpenCode's global config directory, under `XDG_CONFIG_HOME` or `~/.config`. */
const getOpenCodeGlobalConfigDir = (): string => path.join(readXdgDir('XDG_CONFIG_HOME', '.config'), 'opencode');

/** OpenCode's data directory, which holds v1's `auth.json`, under `XDG_DATA_HOME` or `~/.local/share`. */
export const getOpenCodeDataDir = (): string => path.join(readXdgDir('XDG_DATA_HOME', '.local', 'share'), 'opencode');

/**
 * Every config file path OpenCode may load, in load order: the global files,
 * `OPENCODE_CONFIG_DIR`, then `OPENCODE_CONFIG` (a file path).
 *
 * v1 reads `OPENCODE_CONFIG_DIR` on top of the global directory and v2 instead
 * of it. Both are listed here, so nothing either version could load is missed.
 */
const listOpenCodeConfigFilePaths = (): string[] => {
  const configDir = getOpenCodeGlobalConfigDir();
  const filePaths = OPENCODE_CONFIG_FILES.map((fileName) => path.join(configDir, fileName));

  const extraConfigDir = readOptionalString(process.env.OPENCODE_CONFIG_DIR);
  if (extraConfigDir) {
    filePaths.push(...OPENCODE_DIR_CONFIG_FILES.map((fileName) => path.join(path.resolve(extraConfigDir), fileName)));
  }

  const customConfigPath = readOptionalString(process.env.OPENCODE_CONFIG);
  if (customConfigPath) {
    filePaths.push(path.resolve(customConfigPath));
  }

  return filePaths;
};

/** `OPENCODE_CONFIG_CONTENT` (inline config), which OpenCode applies last. */
const readInlineOpenCodeConfig = (): OpenCodeConfigSource | null => {
  const inlineConfig = readOptionalString(process.env.OPENCODE_CONFIG_CONTENT);
  const config = inlineConfig ? parseOpenCodeJsonc(inlineConfig) : null;
  return config ? { config, sourceDir: null } : null;
};

/**
 * Reads the global config files, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG` (a
 * file path) and `OPENCODE_CONFIG_CONTENT` (inline config). Malformed or
 * unreadable sources are skipped rather than failing the caller.
 */
export const readOpenCodeConfigs = async (): Promise<OpenCodeConfigSource[]> => {
  const sources: OpenCodeConfigSource[] = [];
  for (const filePath of listOpenCodeConfigFilePaths()) {
    const source = await readConfigFile(filePath);
    if (source) {
      sources.push(source);
    }
  }

  const inlineSource = readInlineOpenCodeConfig();
  if (inlineSource) {
    sources.push(inlineSource);
  }

  return sources;
};

/**
 * Synchronous twin of readOpenCodeConfigs for the context-window lookups,
 * which run inside synchronous usage builders. The files are small user
 * configs, so a blocking read is cheap.
 */
const readOpenCodeConfigsSync = (): OpenCodeConfigSource[] => {
  const sources: OpenCodeConfigSource[] = [];
  for (const filePath of listOpenCodeConfigFilePaths()) {
    try {
      const config = parseOpenCodeJsonc(readFileSync(filePath, 'utf8'));
      if (config) {
        sources.push({ config, sourceDir: path.dirname(filePath) });
      }
    } catch {
      // A missing or unreadable file contributes nothing.
    }
  }

  const inlineSource = readInlineOpenCodeConfig();
  if (inlineSource) {
    sources.push(inlineSource);
  }

  return sources;
};

/** Model metadata a user declared under `provider.<providerID>.models.<modelID>`. */
export type OpenCodeConfiguredModel = {
  name?: string;
  /** `limit.context`, in tokens. */
  contextLimit?: number;
  /**
   * Effort tiers from the v2.2+ `capabilities.reasoning.effort` field — the
   * only tier source for a custom model, which models.dev does not list.
   * When set, it replaces the catalog's tiers; `supported: false` makes it
   * empty. `variants` then adds or disables tiers on top.
   */
  effortTiers?: string[];
  /**
   * Variant ids in declaration order, mapped to whether they are enabled. A
   * `disabled: true` entry stays in the map as false, so it can also switch
   * off a variant the models.dev catalog offers.
   */
  variants: Map<string, boolean>;
};

/**
 * Applies one model's `variants` to the accumulated map. v1 (and most JSONC
 * configs) write an object keyed by variant id; the v2 schema writes an array
 * of `{ id, ... }` entries. Either form may mark an entry `disabled: true`.
 */
const applyConfiguredVariants = (variants: Map<string, boolean>, rawVariants: unknown): void => {
  const entries: Array<[string, unknown]> = Array.isArray(rawVariants)
    ? rawVariants.flatMap((entry) => {
      const id = readOptionalString(readObjectRecord(entry)?.id);
      return id ? [[id, entry] as [string, unknown]] : [];
    })
    : Object.entries(readObjectRecord(rawVariants) ?? {});

  for (const [rawId, entry] of entries) {
    const id = rawId.trim();
    if (id) {
      variants.set(id, readObjectRecord(entry)?.disabled !== true);
    }
  }
};

/**
 * Reads the effort tiers a model's `capabilities.reasoning` declares.
 * Returns undefined when the config does not declare them, so an earlier
 * source or the models.dev catalog still applies.
 */
const readConfiguredEffortTiers = (rawCapabilities: unknown): string[] | undefined => {
  const reasoning = readObjectRecord(readObjectRecord(rawCapabilities)?.reasoning);
  if (!reasoning) {
    return undefined;
  }
  if (reasoning.supported === false) {
    return [];
  }
  if (!Array.isArray(reasoning.effort)) {
    return undefined;
  }
  return reasoning.effort
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);
};

/**
 * Collects the model metadata the configs declare, keyed `<providerID>/<modelID>`.
 *
 * Custom models (a local `@ai-sdk/openai-compatible` endpoint, say) are
 * absent from the models.dev catalog, so their display name, context window
 * and reasoning tiers (`capabilities.reasoning.effort`, `variants`) exist
 * only here. Later sources override earlier ones field by field, as OpenCode
 * merges its configs; variants accumulate.
 * Both the v1 `provider` and the v2 `providers` sections are read.
 *
 * Consumers: the OpenCode models adapter (picker label, effort values, the
 * model context limit) and OpenCode context usage (the usage-bar window).
 * Without an argument the configs are read synchronously.
 */
export const readOpenCodeConfiguredModels = (
  configs: OpenCodeConfigSource[] = readOpenCodeConfigsSync(),
): Map<string, OpenCodeConfiguredModel> => {
  const models = new Map<string, OpenCodeConfiguredModel>();
  for (const { config } of configs) {
    for (const sectionKey of PROVIDER_SECTION_KEYS) {
      for (const [providerId, providerEntry] of Object.entries(readObjectRecord(config[sectionKey]) ?? {})) {
        const modelEntries = readObjectRecord(readObjectRecord(providerEntry)?.models) ?? {};
        for (const [modelId, modelEntry] of Object.entries(modelEntries)) {
          const modelRecord = readObjectRecord(modelEntry);
          if (!modelRecord) {
            continue;
          }

          const key = `${providerId}/${modelId}`;
          const model = models.get(key) ?? { variants: new Map<string, boolean>() };
          const name = readOptionalString(modelRecord.name);
          if (name) {
            model.name = name;
          }
          const contextLimit = Number(readObjectRecord(modelRecord.limit)?.context);
          if (Number.isFinite(contextLimit) && contextLimit > 0) {
            model.contextLimit = contextLimit;
          }
          const effortTiers = readConfiguredEffortTiers(modelRecord.capabilities);
          if (effortTiers) {
            model.effortTiers = effortTiers;
          }
          applyConfiguredVariants(model.variants, modelRecord.variants);
          models.set(key, model);
        }
      }
    }
  }

  return models;
};

/**
 * Classifies an `apiKey` value. Only a whole-value token is resolvable here;
 * a token inside a longer string depends on substitution this cannot verify,
 * so it fails closed.
 */
const classifyApiKey = (value: unknown, sourceDir: string | null): OpenCodeCredential => {
  if (typeof value !== 'string') {
    return NO_CREDENTIAL;
  }

  const trimmed = value.trim();
  const envMatch = WHOLE_ENV_TOKEN.exec(trimmed);
  if (envMatch) {
    return { kind: 'env', name: envMatch[1] };
  }

  const fileMatch = WHOLE_FILE_TOKEN.exec(trimmed);
  if (fileMatch) {
    return { kind: 'file', path: fileMatch[1], sourceDir };
  }

  if (!trimmed || trimmed.includes('{env:') || trimmed.includes('{file:')) {
    return NO_CREDENTIAL;
  }

  return { kind: 'literal' };
};

const readProviderCredential = (entry: unknown, sourceDir: string | null): OpenCodeCredential => {
  const providerRecord = readObjectRecord(entry);
  for (const sectionKey of API_KEY_SECTION_KEYS) {
    const section = readObjectRecord(providerRecord?.[sectionKey]);
    const credential = classifyApiKey(section?.apiKey, sourceDir);
    if (credential.kind !== 'none') {
      return credential;
    }
  }

  return NO_CREDENTIAL;
};

/**
 * Lists every provider the configs declare, under either shape, with what its
 * `apiKey` points at. A provider declared in several places appears once per
 * declaration.
 */
export const listConfiguredProviders = (
  configs: OpenCodeConfigSource[],
): OpenCodeConfiguredProvider[] => {
  const providers: OpenCodeConfiguredProvider[] = [];
  for (const { config, sourceDir } of configs) {
    for (const sectionKey of PROVIDER_SECTION_KEYS) {
      for (const [id, entry] of Object.entries(readObjectRecord(config[sectionKey]) ?? {})) {
        providers.push({ id, section: sectionKey, credential: readProviderCredential(entry, sourceDir) });
      }
    }
  }

  return providers;
};

/**
 * Resolves a `{file:}` path: `~` is the home directory, and a relative path
 * belongs to the config file that holds it. Inline config has no such file,
 * so a relative path there resolves to nothing.
 */
const resolveCredentialFilePath = ({ path: filePath, sourceDir }: OpenCodeFileCredential): string | null => {
  if (filePath.startsWith('~')) {
    return path.join(os.homedir(), filePath.slice(1));
  }

  if (path.isAbsolute(filePath)) {
    return filePath;
  }

  return sourceDir ? path.resolve(sourceDir, filePath) : null;
};

/**
 * Whether a `{file:}` key file is present: a readable, non-empty regular file.
 * It is checked with `stat` and `access` only and never opened, so the key
 * stays out of this process.
 */
export const hasFileCredential = async (credential: OpenCodeFileCredential): Promise<boolean> => {
  const resolvedPath = resolveCredentialFilePath(credential);
  if (!resolvedPath) {
    return false;
  }

  try {
    const stats = await stat(resolvedPath);
    if (!stats.isFile() || stats.size <= 0) {
      return false;
    }

    await access(resolvedPath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
};
