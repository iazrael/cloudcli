/**
 * Model Context Window Service
 *
 * Single source of truth for the context window a model runs with when the
 * engine does not report one. Claude Code behind an Anthropic-compatible
 * gateway (for example the OpenCode inference endpoint) returns no
 * `modelUsage.contextWindow`, so the provider needs a local answer instead of
 * falling back to one server-wide default.
 *
 * The data source is the models.dev catalog the OpenCode CLI caches in its own
 * database (`kv` -> `models-dev:vN:catalog`, legacy `models-dev:catalog`). It is a
 * local read-only file, refreshed by the CLI itself, and carries `limit.context`
 * per `<family>/<modelId>`.
 *
 * Consumers: the Claude runtime and transcript reader (window denominator), and
 * the OpenCode models provider (same catalog parsing for picker metadata).
 *
 * @module model-context-window
 */

import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { readJsonRecord, readObjectRecord, readOptionalString } from '@/shared/utils.js';
import { getOpenCodeDatabasePath } from '@/modules/providers/list/opencode/opencode-data-root.js';

/** One catalog record; only `limit.context` is read here. */
export type LocalModelCatalogEntry = Record<string, unknown>;

/** `models-dev:v7:catalog` (v7), `models-dev:v2:catalog` (v2.2+), or `models-dev:catalog` (legacy). */
const CATALOG_KV_KEY_PATTERN = /^models-dev:(?:v(\d+):)?catalog$/;

type CatalogCache = {
  path: string;
  mtimeMs: number;
  entries: Map<string, LocalModelCatalogEntry>;
};

/** Parsed catalog, invalidated when the OpenCode database file changes. */
let catalogCache: CatalogCache | null = null;

/** Pre-v7 stores an object/JSON string under `body`; v7 stores gzip+base64 JSON under `base`. */
const decodeCatalogBody = (value: unknown): unknown => {
  const parsed = readJsonRecord(value);
  let body: unknown = parsed?.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (body !== undefined) {
    return body;
  }

  const encodedBase = readOptionalString(parsed?.base);
  if (!encodedBase) {
    return null;
  }
  try {
    const bytes = Buffer.from(encodedBase, 'base64');
    const text = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes).toString('utf8')
      : bytes.toString('utf8');
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

function readCatalogFromDatabase(dbPath: string): Map<string, LocalModelCatalogEntry> {
  const entries = new Map<string, LocalModelCatalogEntry>();
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'models-dev:%'").all() as Array<{
        key?: unknown;
        value?: unknown;
      }>;
      const catalogRow = rows
        .map((row) => {
          const key = typeof row.key === 'string' ? row.key : '';
          const match = CATALOG_KV_KEY_PATTERN.exec(key);
          return match ? { value: row.value, version: Number(match[1] ?? 1) } : null;
        })
        .filter((entry): entry is { value: unknown; version: number } => Boolean(entry))
        .sort((left, right) => right.version - left.version)[0];
      const body = decodeCatalogBody(catalogRow?.value);
      if (Array.isArray(body)) {
        for (const providerEntry of body) {
          const providerRecord = readObjectRecord(providerEntry);
          if (!providerRecord) {
            continue;
          }
          const providerInfo = readObjectRecord(providerRecord.info);
          const providerId = readOptionalString(providerInfo?.id) ?? readOptionalString(providerRecord.id);
          for (const modelEntry of Array.isArray(providerRecord.models) ? providerRecord.models : []) {
            const record = readObjectRecord(modelEntry);
            if (!record) {
              continue;
            }
            const modelId = readOptionalString(record.modelID) ?? readOptionalString(record.id);
            const resolvedProviderId = providerId ?? readOptionalString(record.providerID);
            if (modelId && resolvedProviderId) {
              entries.set(`${resolvedProviderId}/${modelId}`, record);
            }
          }
        }
      } else {
        const families = readObjectRecord(body) ?? {};
        for (const [familyId, family] of Object.entries(families)) {
          const models = readObjectRecord(readObjectRecord(family)?.models) ?? {};
          for (const [modelId, model] of Object.entries(models)) {
            const record = readObjectRecord(model);
            if (record) {
              entries.set(`${familyId}/${modelId}`, record);
            }
          }
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // No database or no cached catalog: callers fall back to their defaults.
  }
  return entries;
}

/**
 * Reads every `<family>/<modelId>` entry of the locally cached models.dev
 * catalog. Consumer: the OpenCode models provider (display names, effort
 * tiers) and `resolveModelContextWindow` below.
 *
 * Parsing is cached by the database file's mtime, so a CLI refresh is picked up
 * on the next call without re-parsing the multi-megabyte JSON per request.
 */
export function readLocalModelCatalog(): Map<string, LocalModelCatalogEntry> {
  const dbPath = getOpenCodeDatabasePath();
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(dbPath).mtimeMs;
  } catch {
    catalogCache = null;
    return new Map();
  }
  if (catalogCache && catalogCache.path === dbPath && catalogCache.mtimeMs === mtimeMs) {
    return catalogCache.entries;
  }
  const entries = readCatalogFromDatabase(dbPath);
  catalogCache = { path: dbPath, mtimeMs, entries };
  return entries;
}

/** `model=window,model2=window2`; explicit entries win over the catalog. */
function readConfiguredWindows(): Map<string, number> {
  const windows = new Map<string, number>();
  for (const part of (process.env.MODEL_CONTEXT_WINDOWS ?? '').split(',')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const modelId = part.slice(0, separator).trim();
    const window = Number(part.slice(separator + 1).trim());
    if (modelId && Number.isFinite(window) && window > 0) {
      windows.set(modelId, window);
    }
  }
  return windows;
}

function readContextLimit(entry: LocalModelCatalogEntry | undefined): number | null {
  const context = Number(readObjectRecord(entry?.limit)?.context);
  return Number.isFinite(context) && context > 0 ? context : null;
}

/** How far the cached catalog may speak for a caller's model. */
export type ModelContextWindowOptions = {
  /**
   * The caller's endpoint is the OpenCode gateway, whose catalog this is. Any
   * other endpoint must leave it false: the cache describes OpenCode's models,
   * not whatever gateway the user configured next.
   */
  allowCatalog?: boolean;
};

/**
 * Resolves the context window for one model id from local metadata.
 *
 * `MODEL_CONTEXT_WINDOWS` (exact id) always applies — it is the operator's
 * statement about this deployment. The cached models.dev catalog is consulted
 * only when the caller allows it (OpenCode gateway), and only through the
 * `opencode-go` / `opencode` families, which are the gateway's own model
 * declarations. A missing catalog or unknown model answers null so the caller
 * keeps its own fallback instead of guessing.
 */
export function resolveModelContextWindow(
  modelId: string | null | undefined,
  options: ModelContextWindowOptions = {},
): number | null {
  const id = modelId?.trim();
  if (!id) {
    return null;
  }

  const configured = readConfiguredWindows().get(id);
  if (configured) {
    return configured;
  }

  if (!options.allowCatalog) {
    return null;
  }

  const entries = readLocalModelCatalog();
  if (entries.size === 0) {
    return null;
  }

  for (const key of [`opencode-go/${id}`, `opencode/${id}`, id]) {
    const limit = readContextLimit(entries.get(key));
    if (limit) {
      return limit;
    }
  }

  return null;
}
