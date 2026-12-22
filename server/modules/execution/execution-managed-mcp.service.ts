/**
 * Managed `cloudcli-execution` stdio bridge for every engine's user-scope MCP
 * config, plus the install-level bearer token the bridge presents.
 *
 * This entry is the ONLY delivery channel for the orchestration tools: engines
 * spawn the bridge from their own config, and chat sessions spawned by this
 * server pass their session id through the engine process environment
 * (`CLOUDCLI_EXECUTION_SESSION`), so calls resolve to the session's
 * coordinator identity. Engines started outside chat (a terminal `claude`, CI)
 * have no session id and act as an external orchestrator bounded by the
 * server's `CLOUDCLI_EXECUTION_ROOTS`. Mirrors the scheduled-tasks managed
 * bridge registration.
 *
 * Consumers: `execution.module.ts` (settings-toggle reconcile) and
 * `server/index.ts` (startup reconciliation).
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appConfigDb } from '@/modules/database/index.js';
import { providerMcpService } from '@/modules/providers/index.js';
import { getModuleDirectory, resolveStableNodeExecPath } from '@/shared/utils.js';

import { getExecutionSettings } from './execution-settings.service.js';

const __dirname = getModuleDirectory(import.meta.url);

const MANAGED_TOKEN_KEY = 'execution_managed_mcp_token';

/** The name the managed bridge is registered under in every engine's config. */
export const EXECUTION_MANAGED_MCP_SERVER_NAME = 'cloudcli-execution';

/** The stdio entrypoint, or the CLI subcommand when running from a package install. */
function getMcpCommand(): { command: string; args: string[] } {
  const bridgePath = path.join(__dirname, 'execution-mcp.js');
  if (fs.existsSync(bridgePath)) {
    return {
      command: resolveStableNodeExecPath(),
      args: [bridgePath],
    };
  }

  return {
    command: 'cloudcli',
    args: ['execution-mcp'],
  };
}

function getMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}`;
}

function getOrCreateManagedToken(): string {
  const existing = appConfigDb.get(MANAGED_TOKEN_KEY);
  if (existing) {
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  appConfigDb.set(MANAGED_TOKEN_KEY, token);
  return token;
}

/** Read-only token lookup for caller authentication; empty until the first registration. */
export function getManagedMcpToken(): string | undefined {
  return appConfigDb.get(MANAGED_TOKEN_KEY) ?? undefined;
}

/**
 * Registers the managed bridge with every engine, or removes it when
 * orchestration is off. Idempotent: re-registering also repairs engines that
 * were installed after the toggle was flipped.
 */
export async function syncManagedMcpRegistration(): Promise<{ registered: boolean }> {
  if (!getExecutionSettings().enabled) {
    await providerMcpService.removeMcpServerFromAllProviders({
      name: EXECUTION_MANAGED_MCP_SERVER_NAME,
      scope: 'user',
    });
    return { registered: false };
  }

  const { command, args } = getMcpCommand();
  await providerMcpService.addMcpServerToAllProviders({
    name: EXECUTION_MANAGED_MCP_SERVER_NAME,
    scope: 'user',
    transport: 'stdio',
    command,
    args,
    env: {
      CLOUDCLI_EXECUTION_MANAGED_TOKEN: getOrCreateManagedToken(),
      CLOUDCLI_EXECUTION_API_URL: getMcpApiUrl(),
    },
    envVars: ['CLOUDCLI_EXECUTION_SESSION'],
  });
  return { registered: true };
}
