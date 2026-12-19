/**
 * Injection seam allowing the server composition root to provide ephemeral,
 * model-invisible per-session Streamable HTTP MCP credentials for coordinator
 * sessions without creating a reverse import from `providers` to `execution`.
 *
 * Consumers: Claude, Codex, Antigravity, and ZCode runtime providers (read);
 * `server/index.ts` (setter).
 */

export type CoordinatorMcpInjection = {
  name: 'cloudcli-execution';
  url: string;
  bearerToken: string;
  /** Non-secret process reuse key for rotating credentials. */
  generation: number;
};

export type CoordinatorMcpResolver = (input: {
  sessionId: string | null | undefined;
  userId: string | number | null | undefined;
  projectPath: string | null | undefined;
}) => CoordinatorMcpInjection | null;

let resolver: CoordinatorMcpResolver | null = null;

/** Registers the coordinator MCP resolver (called once from `server/index.ts`). */
export function setCoordinatorMcpResolver(next: CoordinatorMcpResolver | null): void {
  resolver = next;
}

/** Resolves an ephemeral per-session MCP injection, or null for workers/disabled projects. */
export function resolveCoordinatorMcp(input: {
  sessionId: string | null | undefined;
  userId: string | number | null | undefined;
  projectPath: string | null | undefined;
}): CoordinatorMcpInjection | null {
  if (!resolver || !input.sessionId) {
    return null;
  }
  return resolver(input);
}
