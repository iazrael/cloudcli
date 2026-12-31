import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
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

  constructor(
    fallbackTtlMs: number = 10_000,
    load: AntigravityCatalogLoader = fetchModelsFromAcp,
    readonly getSessionCatalog?: (sessionId: string) => ProviderModelsDefinition | null,
  ) {
    this.catalog = createStaleWhileRefreshValue<ProviderModelsDefinition>({
      load: async () => (await load()) ?? ANTIGRAVITY_BUILTIN_MODELS,
      ttlMs: (models) => (models === ANTIGRAVITY_BUILTIN_MODELS ? fallbackTtlMs : 5 * 60 * 1000),
      // The load falls back instead of rejecting; this only covers a bug in it.
      failureRetryMs: fallbackTtlMs,
      onRefreshError: (error) => console.error('[Antigravity] Model catalog refresh failed:', error),
    });
  }

  /**
   * Returns supported Antigravity models, dynamically loaded or from builtin defaults.
   */
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.catalog.get();
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    const catalog = (sessionId && this.getSessionCatalog?.(sessionId)) || await this.getSupportedModels();
    return buildDefaultProviderCurrentActiveModel(catalog);
  }

  /**
   * Clears the models cache.
   */
  clearCache(): void {
    this.catalog.clear();
  }
}
