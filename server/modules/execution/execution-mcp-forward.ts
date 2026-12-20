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
 * response frame".
 */
export function createExecutionForward(
  options: ExecutionBridgeEnv,
  fetchImpl: typeof fetch = fetch,
): (message: JsonRpcRequest) => Promise<Record<string, unknown> | undefined> {
  return async (message) => {
    if (!options.token) {
      throw new Error('CLOUDCLI_EXECUTION_MANAGED_TOKEN is not configured.');
    }
    const response = await fetchImpl(`${options.apiUrl}/mcp/execution`, {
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
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      let messageText = `Execution MCP request failed (${response.status})`;
      try {
        const parsed = JSON.parse(detail) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error) messageText = parsed.error;
      } catch {
        // The body was not JSON; the status-line message stands.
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
