/**
 * Transparent stdio-to-HTTP JSON-RPC forwarder for the per-session `cloudcli-bot`
 * MCP bridge.
 *
 * Each Bot session spawns this bridge with a session-bound opaque Bearer token
 * (`CLOUDCLI_BOT_MCP_TOKEN`). The bridge sends zero `botId` or `sessionId` headers
 * and never re-declares tool schemas — `/mcp/bots` resolves the unforgeable
 * `(botId, sessionId, generation)` claims solely from the Bearer token.
 *
 * Consumers: `bots-mcp.ts` and `tests/bots-mcp.test.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { JsonRpcRequest } from '@/shared/mcp-stdio.js';
import type { SessionDynamicMcpServer } from '@/shared/types.js';
import { getModuleDirectory, resolveStableNodeExecPath } from '@/shared/utils.js';

const __dirname = getModuleDirectory(import.meta.url);

/** Dynamic MCP server name injected exclusively into active Bot sessions. */
export const BOT_MCP_SERVER_NAME = 'cloudcli-bot';

export type BotBridgeEnv = {
  apiUrl: string;
  token: string;
  timeoutMs: number;
};

/** Reads the bridge environment injected for one active Bot session. */
export function readBotBridgeEnv(env: NodeJS.ProcessEnv = process.env): BotBridgeEnv {
  return {
    apiUrl: (env.CLOUDCLI_BOT_API_URL || `http://127.0.0.1:${env.SERVER_PORT || env.PORT || '3001'}`).replace(/\/$/, ''),
    token: env.CLOUDCLI_BOT_MCP_TOKEN?.trim() || '',
    timeoutMs: (() => {
      const parsed = Number.parseInt(env.CLOUDCLI_BOT_TIMEOUT_MS || '60000', 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
    })(),
  };
}

/**
 * Resolves the stdio entrypoint for `cloudcli-bot` (compiled JS bridge when
 * running from `dist-server`, falling back to `cloudcli bots-mcp` CLI command).
 */
function resolveBotMcpCommand(): { command: string; args: string[] } {
  const bridgePath = path.join(__dirname, 'bots-mcp.js');
  if (fs.existsSync(bridgePath)) {
    return {
      command: resolveStableNodeExecPath(),
      args: [bridgePath],
    };
  }
  return {
    command: 'cloudcli',
    args: ['bots-mcp'],
  };
}

function getDefaultBotMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}`;
}

/**
 * Builds the session-scoped dynamic MCP server entry handed to provider runtimes
 * (ZCode in Batch 2a) without touching any engine's global user MCP config.
 */
export function buildBotSessionMcpServer(input: {
  token: string;
  apiUrl?: string;
}): SessionDynamicMcpServer {
  const { command, args } = resolveBotMcpCommand();
  return {
    type: 'stdio',
    name: BOT_MCP_SERVER_NAME,
    command,
    args,
    env: {
      CLOUDCLI_BOT_MCP_TOKEN: input.token,
      CLOUDCLI_BOT_API_URL: (input.apiUrl || getDefaultBotMcpApiUrl()).replace(/\/$/, ''),
    },
    isolation: 'session',
    alwaysLoad: true,
  };
}

/**
 * Builds the HTTP forwarder invoked by `serveMcpStdio` for every JSON-RPC frame.
 */
export function createBotMcpForward(
  options: BotBridgeEnv,
  fetchImpl: typeof fetch = fetch,
): (message: JsonRpcRequest) => Promise<Record<string, unknown> | undefined> {
  return async (message) => {
    if (!options.token) {
      throw new Error('CLOUDCLI_BOT_MCP_TOKEN is not configured.');
    }
    const response = await fetchImpl(`${options.apiUrl}/mcp/bots`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${options.token}`,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      let messageText = `Bot MCP request failed (${response.status})`;
      try {
        const parsed = JSON.parse(detail) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error) {
          messageText = parsed.error;
        }
      } catch {
        // Non-JSON response body; keep status-line error.
      }
      throw new Error(messageText);
    }
    const body = await response.text();
    if (!body.trim()) {
      return undefined;
    }
    return JSON.parse(body) as Record<string, unknown>;
  };
}
