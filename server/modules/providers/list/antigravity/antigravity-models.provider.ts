import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { appConfigDb, hasConnection } from '@/modules/database/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import type { StaleWhileRefreshValue } from '@/shared/utils.js';
import {
  buildDefaultProviderCurrentActiveModel,
  createStaleWhileRefreshValue,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

import { AntigravityAcpClient } from './antigravity-acp-client.js';
import { AntigravityAcpModelConfig } from './antigravity-acp-model-config.js';
import { getAntigravityOauthTokenPath } from './antigravity-data-root.js';
import { tryResolveEnginePath } from './antigravity-engine-path.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';
// A failed probe cannot tell us which models are installed. Keep only the engine default.
/** Used by the title service and capability tests to distinguish an unavailable catalog. */
export const ANTIGRAVITY_BUILTIN_MODELS: ProviderModelsDefinition = {
  DEFAULT: 'default', OPTIONS: [{ value: 'default', label: 'Antigravity' }],
};

const ANTIGRAVITY_CATALOG_CACHE_KEY = 'antigravity_acp_model_catalog_v1';

/** Persistence adapter for the last healthy ACP model catalog. */
type AntigravityCatalogStore = {
  read(): ProviderModelsDefinition | null;
  write(catalog: ProviderModelsDefinition): void;
  clear(): void;
};

function parsePersistedEffortConfig(raw: unknown): ProviderModelOption['effort'] | undefined {
  const record = readObjectRecord(raw);
  if (!record || !Array.isArray(record.values)) return undefined;
  const values: NonNullable<ProviderModelOption['effort']>['values'] = [];
  for (const item of record.values) {
    const entry = readObjectRecord(item);
    const value = readOptionalString(entry?.value);
    if (!value) return undefined;
    const description = readOptionalString(entry?.description);
    values.push({
      value,
      ...(description ? { description } : {}),
    });
  }
  if (values.length === 0) return undefined;
  const defaultEffort = readOptionalString(record.default);
  return {
    values,
    ...(defaultEffort ? { default: defaultEffort } : {}),
  };
}

function parsePersistedCatalog(raw: string | null): ProviderModelsDefinition | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = readObjectRecord(parsed);
  const defaultModel = readOptionalString(record?.DEFAULT);
  if (!defaultModel || !Array.isArray(record?.OPTIONS) || record.OPTIONS.length === 0) {
    return null;
  }
  const options: ProviderModelOption[] = [];
  for (const item of record.OPTIONS) {
    const entry = readObjectRecord(item);
    const value = readOptionalString(entry?.value);
    const label = readOptionalString(entry?.label);
    if (!value || !label) return null;
    const group = readOptionalString(entry?.group);
    const description = readOptionalString(entry?.description);
    const effort = entry?.effort !== undefined ? parsePersistedEffortConfig(entry.effort) : undefined;
    if (entry?.effort !== undefined && !effort) return null;
    options.push({
      value,
      label,
      ...(group ? { group } : {}),
      ...(description ? { description } : {}),
      ...(effort ? { effort } : {}),
    });
  }
  // Never hydrate the builtin placeholder as a persisted catalog.
  if (options.length === 1 && options[0].value === ANTIGRAVITY_BUILTIN_MODELS.DEFAULT) {
    return null;
  }
  return { DEFAULT: defaultModel, OPTIONS: options };
}

/**
 * Persists the last healthy Antigravity ACP model catalog in `app_config` so
 * server restarts serve the previous catalog immediately while refreshing in
 * the background.
 * Consumers: `AntigravityProvider` and Antigravity model catalog tests.
 */
export function createAppConfigAntigravityCatalogStore(): AntigravityCatalogStore {
  return {
    read(): ProviderModelsDefinition | null {
      if (!hasConnection()) return null;
      try {
        return parsePersistedCatalog(appConfigDb.get(ANTIGRAVITY_CATALOG_CACHE_KEY));
      } catch {
        return null;
      }
    },
    write(catalog: ProviderModelsDefinition): void {
      if (!hasConnection() || catalog === ANTIGRAVITY_BUILTIN_MODELS) return;
      try {
        appConfigDb.set(ANTIGRAVITY_CATALOG_CACHE_KEY, JSON.stringify(catalog));
      } catch (error) {
        console.warn('[Antigravity] Could not persist ACP model catalog:', error instanceof Error ? error.message : 'unknown');
      }
    },
    clear(): void {
      if (!hasConnection()) return;
      try {
        appConfigDb.remove(ANTIGRAVITY_CATALOG_CACHE_KEY);
      } catch (error) {
        console.warn('[Antigravity] Could not clear persisted ACP model catalog:', error instanceof Error ? error.message : 'unknown');
      }
    },
  };
}

// agy advertises effort for the selected model only. Inspect each selection in
// an isolated, prompt-free process, never changing a user's resident session.
async function fetchModelsFromAcp(): Promise<ProviderModelsDefinition | null> {
  const enginePath = tryResolveEnginePath();
  if (!enginePath) return null;
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-models-'));
  let client: AntigravityAcpClient | undefined;
  try {
    // Stage a read-only copy of any file-backed OAuth token into the isolated probe
    // directory so headless/Linux or custom CLOUDCLI_ANTIGRAVITY_DATA_DIR setups can
    // authenticate without writing to the user's live data directory.
    const probeDataDir = path.join(cwd, 'data');
    await fs.mkdir(probeDataDir, { recursive: true, mode: 0o700 });
    await fs.copyFile(
      getAntigravityOauthTokenPath(),
      path.join(probeDataDir, 'antigravity-oauth-token'),
    ).catch((err: NodeJS.ErrnoException) => {
      if (err?.code !== 'ENOENT') {
        console.warn('[Antigravity] Could not stage OAuth token for catalog probe:', err?.code ?? err?.message);
      }
    });
    client = new AntigravityAcpClient({
      enginePath, cwd, env: buildAntigravitySubprocessEnv(),
      args: ['acp', '--gemini-dir', cwd, '--app-data-dir', 'data', '--cli_dir_name', 'catalog',
        '--sandbox', '--include-default-customizations=false'],
    });
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const config = new AntigravityAcpModelConfig({});
    const probe = client;
    let sessionId = '';
    await probe.request('session/new', { cwd, mcpServers: [] }, undefined, response => {
      const session = readObjectRecord(response);
      sessionId = readOptionalString(session?.sessionId) ?? '';
      if (!sessionId) throw new Error('Missing catalog session');
      config.update(session?.configOptions);
      config.observe(probe, sessionId);
    });
    const catalog = config.catalog();
    if (!catalog) throw new Error('Missing ACP model selector');
    for (const option of catalog.OPTIONS) {
      if (option.value === catalog.DEFAULT) continue;
      try {
        await config.select(client, sessionId, option.value);
      } catch (error) {
        console.warn('[Antigravity] Cannot read model effort options:', error instanceof Error ? error.name : 'unknown');
        if (client.isClosed()) break;
        continue;
      }
      const selected = config.catalog()?.OPTIONS.find(row => row.value === option.value);
      if (selected?.effort) option.effort = selected.effort;
    }
    return catalog;
  } catch (error) {
    console.warn('[Antigravity] ACP catalog unavailable:', error instanceof Error ? error.name : 'unknown');
    return null;
  } finally {
    await client?.shutdown();
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

/** One catalog read; injectable so tests can drive the cache without a CLI process. */
type AntigravityCatalogLoader = () => Promise<ProviderModelsDefinition | null>;

/** Models facet for AntigravityProvider, with independent global and live catalogs. */
export class AntigravityProviderModels implements IProviderModels {
  private readonly catalog: StaleWhileRefreshValue<ProviderModelsDefinition>;
  private persistedCatalog: ProviderModelsDefinition | null | undefined;
  private hasSettledLiveLoad = false;
  private lastHealthyCatalog: ProviderModelsDefinition | null = null;
  private lastLoadSucceeded = false;
  private cacheGeneration = 0;

  constructor(
    fallbackTtlMs: number = 10_000,
    load: AntigravityCatalogLoader = fetchModelsFromAcp,
    readonly getSessionCatalog?: (sessionId: string) => ProviderModelsDefinition | null,
    private readonly catalogStore?: AntigravityCatalogStore,
  ) {
    this.catalog = createStaleWhileRefreshValue<ProviderModelsDefinition>({
      load: async () => {
        const startedIn = this.cacheGeneration;
        const fresh = await load();
        if (startedIn !== this.cacheGeneration) {
          return fresh ?? ANTIGRAVITY_BUILTIN_MODELS;
        }
        if (fresh) {
          this.hasSettledLiveLoad = true;
          this.lastHealthyCatalog = fresh;
          this.lastLoadSucceeded = true;
          this.catalogStore?.write(fresh);
          return fresh;
        }
        this.lastLoadSucceeded = false;
        // Preserve the last healthy live or persisted catalog across transient
        // probe failures instead of collapsing the picker to the builtin default.
        if (this.lastHealthyCatalog) {
          this.hasSettledLiveLoad = true;
          return this.lastHealthyCatalog;
        }
        return ANTIGRAVITY_BUILTIN_MODELS;
      },
      ttlMs: () => (this.lastLoadSucceeded ? 5 * 60 * 1000 : fallbackTtlMs),
      // The load falls back instead of rejecting; this only covers a bug in it.
      failureRetryMs: fallbackTtlMs,
      onRefreshError: (error) => console.error('[Antigravity] Model catalog refresh failed:', error),
    });
  }

  /**
   * Returns supported Antigravity models, serving the persisted last-known
   * catalog immediately after restart while refreshing via ACP in the background.
   */
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (!this.hasSettledLiveLoad) {
      if (this.persistedCatalog === undefined) {
        this.persistedCatalog = this.catalogStore?.read() ?? null;
        if (this.persistedCatalog) {
          this.lastHealthyCatalog = this.persistedCatalog;
        }
      }
      if (this.persistedCatalog) {
        void this.catalog.get().catch(() => undefined);
        return this.persistedCatalog;
      }
    }
    return this.catalog.get();
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    const catalog = (sessionId && this.getSessionCatalog?.(sessionId)) || await this.getSupportedModels();
    return buildDefaultProviderCurrentActiveModel(catalog);
  }

  /**
   * Clears both the in-memory and persisted model catalog cache.
   */
  clearCache(): void {
    this.cacheGeneration += 1;
    this.persistedCatalog = undefined;
    this.hasSettledLiveLoad = false;
    this.lastHealthyCatalog = null;
    this.lastLoadSucceeded = false;
    this.catalog.clear();
    this.catalogStore?.clear();
  }
}
