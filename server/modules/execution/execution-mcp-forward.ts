/**
 * The transparent request forwarder of the `cloudcli-execution` stdio bridge.
 *
 * One MCP-over-HTTP POST per JSON-RPC message to the local `/mcp/execution`
 * endpoint, authenticated with the managed bridge token; the tool set stays
 * owned by `execution.routes.ts` alone — the bridge never re-declares it.
 * Split from the `execution-mcp.ts` entry so tests can exercise forwarding
 * without opening a stdio listener.
 *
 * Consumers: `execution-mcp.ts` and `tests/execution-mcp-forward.test.ts`.
 */

import type { JsonRpcRequest } from '@/shared/mcp-stdio.js';

export type ExecutionBridgeEnv = {
  apiUrl: string;
  token: string;
  /** Optional coordinator session the bridge acts as; absent for terminal engines. */
  sessionId?: string;
  timeoutMs: number;
};

/** Reads the bridge environment written by the managed registration. */
export function readExecutionBridgeEnv(env: NodeJS.ProcessEnv = process.env): ExecutionBridgeEnv {
  return {
    apiUrl: (env.CLOUDCLI_EXECUTION_API_URL || `http://127.0.0.1:${env.SERVER_PORT || env.PORT || '3001'}`).replace(/\/$/, ''),
    token: env.CLOUDCLI_EXECUTION_MANAGED_TOKEN || '',
    sessionId: env.CLOUDCLI_EXECUTION_SESSION?.trim() || undefined,
    timeoutMs: Number.parseInt(env.CLOUDCLI_EXECUTION_TIMEOUT_MS || '60000', 10),
  };
}

/**
 * Builds the forwarder. A non-2xx answer surfaces the endpoint's `error`
 * message so the engine can show it to the agent; an empty body (HTTP 202 for
 * notifications) maps to `undefined`, which the stdio loop treats as "no
 * response frame". Failures log a short diagnostic line to stderr (never
 * stdout, which carries the JSON-RPC stream) without the bearer token.
 */
export function createExecutionForward(
  options: ExecutionBridgeEnv,
  fetchImpl: typeof fetch = fetch,
): (message: JsonRpcRequest) => Promise<Record<string, unknown> | undefined> {
  const sessionPrefix = options.sessionId ? options.sessionId.slice(0, 12) : undefined;
  return async (message) => {
    const method = typeof message.method === 'string' && message.method.trim() ? message.method.trim() : 'unknown';
    if (!options.token) {
      console.error('[ExecutionMCPBridge] 转发失败', {
        method,
        sessionPrefix,
        error: 'CLOUDCLI_EXECUTION_MANAGED_TOKEN is not configured.',
      });
      throw new Error('CLOUDCLI_EXECUTION_MANAGED_TOKEN is not configured.');
    }
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetchImpl(`${options.apiUrl}/mcp/execution`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${options.token}`,
          ...(options.sessionId ? { 'x-cloudcli-execution-session': options.sessionId } : {}),
        },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      console.error('[ExecutionMCPBridge] 转发失败', {
        method,
        elapsedMs: Date.now() - startedAt,
        sessionPrefix,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      let messageText = `Execution MCP request failed (${response.status})`;
      try {
        const parsed = JSON.parse(detail) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error) messageText = parsed.error;
      } catch {
        // The body was not JSON; the status-line message stands.
      }
      console.error('[ExecutionMCPBridge] 转发失败', {
        method,
        status: response.status,
        elapsedMs: Date.now() - startedAt,
        sessionPrefix,
        error: messageText,
      });
      throw new Error(messageText);
    }
    const body = await response.text();
    if (!body.trim()) {
      return undefined;
    }
    return JSON.parse(body) as Record<string, unknown>;
  };
}
