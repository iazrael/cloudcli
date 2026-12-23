/**
 * Persistent settings, environment fallback, and live connectivity probes for
 * Bot memory hybrid vector retrieval (`CLOUDCLI_BOT_EMBEDDING_*` + `app_config`).
 *
 * Precedence:
 * 1. When the user saves settings via the Settings UI (`app_config` key
 *    `bot_memory_embedding_settings`), those settings take precedence over env vars
 *    (including explicit `enabled: false` to disable env-configured embeddings).
 * 2. When no UI override exists, reads the 5 `CLOUDCLI_BOT_EMBEDDING_*` env vars.
 * 3. `resetBotEmbeddingSettings()` deletes the UI override to fall back to env vars.
 *
 * Consumers: `bot-memory-manager.service.ts`, `bots.routes.ts`, and tests.
 */

import { appConfigDb } from '@/modules/database/index.js';
import type {
  BotEmbeddingSettingsSource,
  BotEmbeddingSettingsView,
  FetchBotEmbeddingModelsInput,
  FetchBotEmbeddingModelsResult,
  TestBotEmbeddingInput,
  TestBotEmbeddingResult,
  UpdateBotEmbeddingSettingsInput,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import type { BotEmbeddingProvider } from './markdown-hybrid-index.service.js';
import { createOpenAiCompatibleEmbeddingProvider } from './markdown-hybrid-index.service.js';

const SETTINGS_KEY = 'bot_memory_embedding_settings';
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_PROBE_TIMEOUT_MS = 30_000;
const PROBE_INPUT_TEXT = 'cloudcli embedding connectivity check';

/** Default request timeout (ms) for Bot memory embedding calls. Consumed by `bot-embedding-settings.service.ts` and tests. */
export const DEFAULT_BOT_EMBEDDING_TIMEOUT_MS = 8_000;

/** Default minimum cosine similarity for vector-only Bot memory matches. Consumed by `bot-embedding-settings.service.ts` and tests. */
export const DEFAULT_BOT_EMBEDDING_MIN_COSINE = 0.3;

type StoredBotEmbeddingSettings = {
  enabled: boolean;
  endpointUrl: string;
  model: string;
  apiKey: string;
  apiKeyCleared?: boolean;
  timeoutMs: number;
  minVectorCosine: number;
};

type CachedProviderState = {
  signature: string;
  provider: BotEmbeddingProvider | null;
};

let cachedProviderState: CachedProviderState | null = null;

function parseValidTimeoutMs(raw: unknown, fallback = DEFAULT_BOT_EMBEDDING_TIMEOUT_MS): number {
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(num)));
}

function parseValidMinCosine(raw: unknown, fallback = DEFAULT_BOT_EMBEDDING_MIN_COSINE): number {
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    return fallback;
  }
  return Number(num.toFixed(4));
}

function assertValidHttpUrl(rawUrl: string, fieldName: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AppError(`${fieldName} is required.`, {
      code: 'INVALID_BOT_EMBEDDING_SETTINGS',
      statusCode: 400,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(`${fieldName} must be a valid http(s) URL.`, {
      code: 'INVALID_BOT_EMBEDDING_SETTINGS',
      statusCode: 400,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(`${fieldName} must use http:// or https://.`, {
      code: 'INVALID_BOT_EMBEDDING_SETTINGS',
      statusCode: 400,
    });
  }
  return trimmed;
}

function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.length <= 8) {
    return '••••';
  }
  const prefix = trimmed.slice(0, Math.min(3, trimmed.length - 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}••••${suffix}`;
}

function readEnvEmbeddingConfig(): {
  configured: boolean;
  endpointUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  minVectorCosine: number;
} {
  const endpointUrl = process.env.CLOUDCLI_BOT_EMBEDDING_URL?.trim() ?? '';
  const model = process.env.CLOUDCLI_BOT_EMBEDDING_MODEL?.trim() ?? '';
  const apiKey = process.env.CLOUDCLI_BOT_EMBEDDING_API_KEY?.trim() ?? '';
  const timeoutMs = parseValidTimeoutMs(process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS);
  const minVectorCosine = parseValidMinCosine(process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE);
  return {
    configured: Boolean(endpointUrl && model),
    endpointUrl,
    model,
    apiKey,
    timeoutMs,
    minVectorCosine,
  };
}

function readStoredEmbeddingSettings(): StoredBotEmbeddingSettings | null {
  const raw = appConfigDb.get(SETTINGS_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    return {
      enabled: obj.enabled === true,
      endpointUrl: typeof obj.endpointUrl === 'string' ? obj.endpointUrl.trim() : '',
      model: typeof obj.model === 'string' ? obj.model.trim() : '',
      apiKey: typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '',
      ...(obj.apiKeyCleared === true ? { apiKeyCleared: true } : {}),
      timeoutMs: parseValidTimeoutMs(obj.timeoutMs),
      minVectorCosine: parseValidMinCosine(obj.minVectorCosine),
    };
  } catch {
    console.warn('[BotEmbeddingSettings] Ignored corrupted JSON in app_config.');
    return null;
  }
}

function normalizeOriginForKeyReuse(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function resolveEffectiveRaw(): {
  enabled: boolean;
  endpointUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  minVectorCosine: number;
  source: BotEmbeddingSettingsSource;
  envConfigured: boolean;
} {
  const env = readEnvEmbeddingConfig();
  const stored = readStoredEmbeddingSettings();
  if (stored) {
    const active = stored.enabled && Boolean(stored.endpointUrl && stored.model);
    const sameEnvOrigin = Boolean(
      stored.endpointUrl
      && env.endpointUrl
      && normalizeOriginForKeyReuse(stored.endpointUrl) === normalizeOriginForKeyReuse(env.endpointUrl),
    );
    const effectiveApiKey = stored.apiKey || (!stored.apiKeyCleared && sameEnvOrigin ? env.apiKey : '');
    return {
      ...stored,
      apiKey: effectiveApiKey,
      enabled: stored.enabled,
      source: active ? 'ui' : 'disabled',
      envConfigured: env.configured,
    };
  }
  return {
    enabled: env.configured,
    endpointUrl: env.endpointUrl,
    model: env.model,
    apiKey: env.apiKey,
    timeoutMs: env.timeoutMs,
    minVectorCosine: env.minVectorCosine,
    source: env.configured ? 'env' : 'none',
    envConfigured: env.configured,
  };
}

function toView(effective: ReturnType<typeof resolveEffectiveRaw>): BotEmbeddingSettingsView {
  return {
    enabled: effective.enabled,
    endpointUrl: effective.endpointUrl,
    model: effective.model,
    timeoutMs: effective.timeoutMs,
    minVectorCosine: effective.minVectorCosine,
    hasApiKey: Boolean(effective.apiKey),
    apiKeyPreview: maskApiKey(effective.apiKey),
    source: effective.source,
    envConfigured: effective.envConfigured,
  };
}

/**
 * Clears the cached `BotEmbeddingProvider` instance so subsequent lookups rebuild
 * from the latest `app_config` or environment variables.
 * Consumed by `bot-embedding-settings.service.ts` and tests.
 */
export function clearBotEmbeddingProviderCache(): void {
  cachedProviderState = null;
}

/**
 * Returns the redacted view of the currently effective Bot memory embedding configuration.
 * Consumed by `bots.routes.ts` and tests.
 */
export function getBotEmbeddingSettingsView(): BotEmbeddingSettingsView {
  return toView(resolveEffectiveRaw());
}

/**
 * Persists a UI override for Bot memory embedding settings in `app_config` and
 * invalidates the provider cache so changes take effect immediately without restart.
 * Consumed by `bots.routes.ts` and tests.
 */
export function updateBotEmbeddingSettings(
  input: UpdateBotEmbeddingSettingsInput,
): BotEmbeddingSettingsView {
  const previous = resolveEffectiveRaw();
  const endpointUrl = input.endpointUrl.trim();
  const model = input.model.trim();

  if (input.enabled) {
    assertValidHttpUrl(endpointUrl, 'endpointUrl');
    if (!model) {
      throw new AppError('model is required when embedding is enabled.', {
        code: 'INVALID_BOT_EMBEDDING_SETTINGS',
        statusCode: 400,
      });
    }
  } else if (endpointUrl) {
    assertValidHttpUrl(endpointUrl, 'endpointUrl');
  }

  let timeoutMs = previous.timeoutMs;
  if (input.timeoutMs !== undefined) {
    if (!Number.isFinite(input.timeoutMs) || input.timeoutMs < MIN_TIMEOUT_MS || input.timeoutMs > MAX_TIMEOUT_MS) {
      throw new AppError(`timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`, {
        code: 'INVALID_BOT_EMBEDDING_SETTINGS',
        statusCode: 400,
      });
    }
    timeoutMs = Math.round(input.timeoutMs);
  }

  let minVectorCosine = previous.minVectorCosine;
  if (input.minVectorCosine !== undefined) {
    if (!Number.isFinite(input.minVectorCosine) || input.minVectorCosine < 0 || input.minVectorCosine > 1) {
      throw new AppError('minVectorCosine must be between 0 and 1.', {
        code: 'INVALID_BOT_EMBEDDING_SETTINGS',
        statusCode: 400,
      });
    }
    minVectorCosine = Number(input.minVectorCosine.toFixed(4));
  }

  const stored = readStoredEmbeddingSettings();
  const sameStoredOrigin = Boolean(
    stored?.endpointUrl
    && endpointUrl
    && normalizeOriginForKeyReuse(stored.endpointUrl) === normalizeOriginForKeyReuse(endpointUrl),
  );
  let apiKey = stored && sameStoredOrigin ? stored.apiKey : '';
  let apiKeyCleared = stored?.apiKeyCleared === true;
  if (input.clearApiKey === true) {
    apiKey = '';
    apiKeyCleared = true;
  } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    apiKey = input.apiKey.trim();
    apiKeyCleared = false;
  }

  const next: StoredBotEmbeddingSettings = {
    enabled: input.enabled,
    endpointUrl,
    model,
    apiKey,
    ...(apiKeyCleared ? { apiKeyCleared: true } : {}),
    timeoutMs,
    minVectorCosine,
  };

  appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));
  clearBotEmbeddingProviderCache();
  return getBotEmbeddingSettingsView();
}

/**
 * Deletes any UI override in `app_config` so Bot memory embedding falls back to
 * `CLOUDCLI_BOT_EMBEDDING_*` environment variables (or pure FTS5 if unset).
 * Consumed by `bots.routes.ts` and tests.
 */
export function resetBotEmbeddingSettings(): BotEmbeddingSettingsView {
  appConfigDb.remove(SETTINGS_KEY);
  clearBotEmbeddingProviderCache();
  return getBotEmbeddingSettingsView();
}

/**
 * Dynamically resolves the active `BotEmbeddingProvider` (or `null` when disabled/unconfigured),
 * memoized by effective config signature for hot-reloading without server restarts.
 * Consumed by `bot-memory-manager.service.ts` and tests.
 */
export function resolveBotEmbeddingProvider(): BotEmbeddingProvider | null {
  const effective = resolveEffectiveRaw();
  if (!effective.enabled || !effective.endpointUrl || !effective.model) {
    cachedProviderState = null;
    return null;
  }
  const signature = `${effective.endpointUrl}\u0000${effective.model}\u0000${effective.apiKey}\u0000${effective.timeoutMs}`;
  if (cachedProviderState && cachedProviderState.signature === signature) {
    return cachedProviderState.provider;
  }
  const provider = createOpenAiCompatibleEmbeddingProvider({
    endpointUrl: effective.endpointUrl,
    model: effective.model,
    ...(effective.apiKey ? { apiKey: effective.apiKey } : {}),
    timeoutMs: effective.timeoutMs,
  });
  cachedProviderState = { signature, provider };
  return provider;
}

/**
 * Dynamically resolves the active minimum cosine similarity threshold (`[0, 1]`).
 * Consumed by `bot-memory-manager.service.ts` and tests.
 */
export function resolveBotEmbeddingMinCosine(): number {
  return resolveEffectiveRaw().minVectorCosine;
}

function resolveProbeApiKey(input: {
  endpointUrl: string;
  apiKey?: string;
  useStoredApiKey?: boolean;
}): string {
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    return input.apiKey.trim();
  }
  if (input.useStoredApiKey !== false) {
    const effective = resolveEffectiveRaw();
    const targetOrigin = normalizeOriginForKeyReuse(input.endpointUrl);
    if (effective.apiKey && effective.endpointUrl) {
      const effectiveOrigin = normalizeOriginForKeyReuse(effective.endpointUrl);
      if (targetOrigin && effectiveOrigin && targetOrigin === effectiveOrigin) {
        return effective.apiKey;
      }
    }
  }
  return '';
}

/**
 * Sends a single lightweight embedding probe against the supplied draft endpoint/model
 * and reports connectivity, latency, and vector dimensions.
 * Consumed by `bots.routes.ts` and tests.
 */
export async function testBotEmbeddingConnection(
  input: TestBotEmbeddingInput,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<TestBotEmbeddingResult> {
  const endpointUrl = assertValidHttpUrl(input.endpointUrl, 'endpointUrl');
  const model = input.model.trim();
  if (!model) {
    throw new AppError('model is required to test embedding connectivity.', {
      code: 'INVALID_BOT_EMBEDDING_SETTINGS',
      statusCode: 400,
    });
  }
  const timeoutMs = Math.min(
    MAX_PROBE_TIMEOUT_MS,
    parseValidTimeoutMs(input.timeoutMs, resolveEffectiveRaw().timeoutMs),
  );
  const apiKey = resolveProbeApiKey({
    endpointUrl,
    apiKey: input.apiKey,
    useStoredApiKey: input.useStoredApiKey,
  });
  const provider = createOpenAiCompatibleEmbeddingProvider({
    endpointUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const startedAt = Date.now();
  try {
    const vectors = await provider.embed([PROBE_INPUT_TEXT]);
    const vec = vectors[0];
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!Array.isArray(vec) || vec.length === 0 || !vec.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return {
        ok: false,
        latencyMs,
        model,
        error: 'Embedding endpoint returned an empty or non-numeric vector.',
      };
    }
    return {
      ok: true,
      latencyMs,
      model,
      dimensions: vec.length,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs,
      model,
      error: message,
    };
  }
}

/**
 * Derives an OpenAI-compatible `/v1/models` URL from an embedding endpoint URL.
 */
function deriveModelsUrl(endpointUrl: string): string {
  const parsed = new URL(endpointUrl);
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/embeddings')) {
    parsed.pathname = `${pathname.slice(0, -'/embeddings'.length)}/models`;
  } else if (pathname.endsWith('/v1')) {
    parsed.pathname = `${pathname}/models`;
  } else if (!pathname || pathname === '/') {
    parsed.pathname = '/v1/models';
  } else {
    parsed.pathname = `${pathname}/models`;
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

/**
 * Queries the embedding host's `/v1/models` endpoint so the Settings UI can offer
 * a model picker for local oMLX / Ollama or OpenAI-compatible servers.
 * Consumed by `bots.routes.ts` and tests.
 */
export async function fetchBotEmbeddingModels(
  input: FetchBotEmbeddingModelsInput,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<FetchBotEmbeddingModelsResult> {
  const endpointUrl = assertValidHttpUrl(input.endpointUrl, 'endpointUrl');
  const modelsUrl = deriveModelsUrl(endpointUrl);
  const timeoutMs = Math.min(
    MAX_PROBE_TIMEOUT_MS,
    parseValidTimeoutMs(input.timeoutMs, resolveEffectiveRaw().timeoutMs),
  );
  const apiKey = resolveProbeApiKey({
    endpointUrl,
    apiKey: input.apiKey,
    useStoredApiKey: input.useStoredApiKey,
  });
  const fetchImpl = options.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    const response = await fetchImpl(modelsUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new AppError(`Models endpoint returned HTTP ${response.status}.`, {
        code: 'BOT_EMBEDDING_MODELS_FAILED',
        statusCode: 502,
      });
    }
    const payload = (await response.json()) as {
      data?: Array<{ id?: unknown }>;
      models?: Array<{ id?: unknown; name?: unknown }>;
    };
    const seen = new Set<string>();
    const models: string[] = [];
    const addModel = (candidate: unknown) => {
      if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          models.push(trimmed);
        }
      }
    };
    if (Array.isArray(payload.data)) {
      for (const item of payload.data) {
        addModel(item?.id);
      }
    }
    if (Array.isArray(payload.models)) {
      for (const item of payload.models) {
        addModel(item?.id ?? item?.name);
      }
    }
    return { models, modelsUrl };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new AppError(`Failed to fetch models from ${modelsUrl}: ${message}`, {
      code: 'BOT_EMBEDDING_MODELS_FAILED',
      statusCode: 502,
    });
  } finally {
    clearTimeout(timer);
  }
}
