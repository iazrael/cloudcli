/**
 * Standalone HTTP bridge exposing a local `tobi/qmd` daemon via CloudCLI's
 * generic external memory HTTP contract:
 * - `GET  /health` -> bridge status summary
 * - `POST /recall` -> `{ hits: BridgeRecallHit[] }`
 * - `POST /read`   -> `BridgeDocumentReadResult` (`404` when absent, `400`/`403` on invalid URI)
 *
 * Run with:
 *   CLOUDCLI_BOT_QMD_URL=http://127.0.0.1:8181 npx tsx scripts/qmd-memory-bridge/server.ts
 */

import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

import {
  BridgeError,
  createQmdExternalMemoryProvider,
  readEnvQmdExternalMemoryConfig,
} from './qmd-provider.js';
import type { BridgeMemoryCategory, BridgeMemoryTier, BridgeRecallProvider } from './qmd-provider.js';

const MAX_BODY_BYTES = 1024 * 1024;

function writeJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isAuthorized(req: http.IncomingMessage, expectedApiKey: string): boolean {
  if (!expectedApiKey) {
    return true;
  }
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return false;
  }
  const provided = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8');
  const expected = Buffer.from(expectedApiKey, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new BridgeError('Request body too large.', { code: 'PAYLOAD_TOO_LARGE', statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new BridgeError('JSON body must be an object.', { code: 'INVALID_BODY', statusCode: 400 }));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new BridgeError('Malformed JSON body.', { code: 'INVALID_JSON', statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function parseTiers(raw: unknown): BridgeMemoryTier[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const valid = raw.filter((item): item is BridgeMemoryTier => item === 'semantic' || item === 'episodic');
  return valid.length > 0 ? valid : undefined;
}

function parseCategories(raw: unknown): BridgeMemoryCategory[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const allowed = new Set<BridgeMemoryCategory>(['observation', 'experience', 'decision', 'preference']);
  const valid = raw.filter(
    (item): item is BridgeMemoryCategory => typeof item === 'string' && allowed.has(item as BridgeMemoryCategory),
  );
  return valid.length > 0 ? valid : undefined;
}

export function createQmdBridgeServer(options: {
  provider: BridgeRecallProvider;
  apiKey?: string;
  meta?: {
    qmdUrl: string;
    collections: string[];
    searchMode: string;
  };
}): http.Server {
  const apiKey = options.apiKey?.trim() || '';

  return http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (method === 'GET' && url.pathname === '/health') {
        writeJson(res, 200, {
          ok: true,
          provider: options.provider.id,
          ...(options.meta ?? {}),
        });
        return;
      }

      if (!isAuthorized(req, apiKey)) {
        writeJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (method === 'POST' && url.pathname === '/recall') {
        const body = await readJsonBody(req);
        const query = typeof body.query === 'string' ? body.query : '';
        const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
          ? Math.max(1, Math.min(50, Math.floor(body.limit)))
          : 5;
        const nowMs = typeof body.nowMs === 'number' && Number.isFinite(body.nowMs)
          ? body.nowMs
          : Date.now();
        const hits = await options.provider.recall({
          botId: typeof body.botId === 'string' ? body.botId : 'external',
          projectPath: typeof body.projectPath === 'string' ? body.projectPath : null,
          query,
          tiers: parseTiers(body.tiers),
          categories: parseCategories(body.categories),
          limit,
          nowMs,
        });
        writeJson(res, 200, { hits });
        return;
      }

      if (method === 'POST' && url.pathname === '/read') {
        const body = await readJsonBody(req);
        const uri = typeof body.uri === 'string' ? body.uri : '';
        if (!uri.trim()) {
          writeJson(res, 400, { error: 'uri is required.' });
          return;
        }
        if (typeof options.provider.readDocument !== 'function') {
          writeJson(res, 501, { error: 'Document reading is not supported.' });
          return;
        }
        const doc = await options.provider.readDocument({
          uri,
          projectPath: typeof body.projectPath === 'string' ? body.projectPath : null,
          fromLine: typeof body.fromLine === 'number' ? body.fromLine : undefined,
          maxLines: typeof body.maxLines === 'number' ? body.maxLines : undefined,
          maxChars: typeof body.maxChars === 'number' ? body.maxChars : undefined,
        });
        if (!doc) {
          writeJson(res, 404, { error: 'Document not found.' });
          return;
        }
        writeJson(res, 200, doc);
        return;
      }

      writeJson(res, 404, { error: 'Not found' });
    })().catch((error: unknown) => {
      if (error instanceof BridgeError) {
        writeJson(res, error.statusCode, { error: error.message, code: error.code });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error('[qmd-memory-bridge] Request failed:', message);
      writeJson(res, 502, { error: message });
    });
  });
}

function startFromEnv(): void {
  const cfg = readEnvQmdExternalMemoryConfig();
  if (!cfg.baseUrl) {
    console.error('[qmd-memory-bridge] CLOUDCLI_BOT_QMD_URL is required.');
    process.exit(1);
  }
  const qmdApiKey = process.env.CLOUDCLI_BOT_QMD_API_KEY?.trim();
  const bridgeApiKey = process.env.BRIDGE_API_KEY?.trim() || '';
  const host = process.env.BRIDGE_HOST?.trim() || '127.0.0.1';
  const port = Number(process.env.BRIDGE_PORT) || 8182;

  const provider = createQmdExternalMemoryProvider({
    baseUrl: cfg.baseUrl,
    ...(cfg.collections.length > 0 ? { collections: cfg.collections } : {}),
    searchMode: cfg.searchMode,
    timeoutMs: cfg.timeoutMs,
    scoreDiscount: cfg.scoreDiscount,
    ...(qmdApiKey ? { apiKey: qmdApiKey } : {}),
    throwOnError: true,
  });

  const server = createQmdBridgeServer({
    provider,
    apiKey: bridgeApiKey,
    meta: {
      qmdUrl: cfg.baseUrl,
      collections: cfg.collections,
      searchMode: cfg.searchMode,
    },
  });

  server.listen(port, host, () => {
    console.log(`[qmd-memory-bridge] Listening on http://${host}:${port} -> ${cfg.baseUrl}`);
  });

  const shutdown = () => {
    provider.close?.();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  startFromEnv();
}
