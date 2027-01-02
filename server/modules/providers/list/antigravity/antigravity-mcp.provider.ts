import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NestedJsonMcpProvider } from '@/modules/providers/shared/mcp/nested-json-mcp.provider.js';
import type {
  McpScope,
  ProviderMcpServer,
  SessionDynamicMcpServer,
  UpsertProviderMcpServerInput,
} from '@/shared/types.js';
import {
  AppError,
  listFoldersUpToGitRoot,
  readJsonConfig,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
} from '@/shared/utils.js';

const ANTIGRAVITY_PROJECT_MCP_FILES = [
  '.agents/mcp_config.json',
  '.gemini/mcp_config.json',
  'mcp_config.json',
  '.antigravity/mcp_config.json',
] as const;

/** Fields edited by CloudCLI's MCP form; unknown CLI fields (`disabled`, tool lists, etc.) stay intact on save. */
const ANTIGRAVITY_EDITED_FIELDS = new Set([
  'command',
  'args',
  'env',
  'cwd',
  'serverUrl',
  'url',
  'headers',
  'transport',
]);

/** Antigravity creates an empty 0-byte user config on first start; treat it as an empty object. */
async function readAntigravityMcpConfig(filePath: string): Promise<Record<string, unknown>> {
  const file = await stat(filePath).catch(() => null);
  if (file?.size === 0) return {};
  return readJsonConfig(filePath);
}

/**
 * Antigravity MCP adapter.
 * Consumers: `AntigravityProvider` (user/project CRUD) and `AntigravityRuntimeProvider`
 * (injecting project-level MCP servers into ACP `session/new` / `session/load`).
 */
export class AntigravityMcpProvider extends NestedJsonMcpProvider {
  constructor() {
    super(
      'antigravity',
      ANTIGRAVITY_PROJECT_MCP_FILES,
      () => path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
      true,
    );
  }

  /**
   * Lists enabled project-level MCP servers from `workspacePath` upward to the
   * nearest git root in the ACP `SessionDynamicMcpServer` shape.
   *
   * `agy acp` starts user-level `~/.gemini/config/mcp_config.json` servers on
   * its own but does not start project-level `.agents/mcp_config.json` servers
   * (verified on agy 1.6.7). The nearest config file wins per server name, and
   * an explicit `disabled: true` masks any matching entry in an ancestor folder.
   */
  async listAcpProjectServers(workspacePath: string): Promise<SessionDynamicMcpServer[]> {
    const resolved = new Map<string, SessionDynamicMcpServer | null>();
    for (const folder of await listFoldersUpToGitRoot(workspacePath)) {
      let file: string | undefined;
      for (const relativePath of ANTIGRAVITY_PROJECT_MCP_FILES) {
        const candidate = path.join(folder, relativePath);
        if (await stat(candidate).then((entry) => entry.isFile(), () => false)) {
          file = candidate;
          break;
        }
      }
      if (!file) continue;

      let stored: Record<string, unknown>;
      try {
        stored = this.records(await readAntigravityMcpConfig(file));
      } catch (error) {
        console.warn('[AntigravityMcp] Skipped unreadable project MCP config:', {
          file,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      for (const [name, entry] of Object.entries(stored)) {
        if (resolved.has(name)) continue;
        if (readObjectRecord(entry)?.disabled === true) {
          resolved.set(name, null);
          continue;
        }
        const server = this.normalizeServerConfig('project', name, entry);
        if (!server) continue;
        if (server.transport === 'stdio' && server.command) {
          resolved.set(name, {
            type: 'stdio',
            name,
            command: server.command,
            args: server.args ?? [],
            ...(server.cwd ? { cwd: server.cwd } : {}),
            ...(server.env ? { env: server.env } : {}),
          });
        } else if (server.transport === 'http' && server.url) {
          resolved.set(name, {
            type: 'http',
            name,
            url: server.url,
            ...(server.headers ? { headers: server.headers } : {}),
          });
        }
      }
    }

    return [...resolved.values()].filter((server): server is SessionDynamicMcpServer => server !== null);
  }

  protected records(config: Record<string, unknown>): Record<string, unknown> {
    return readObjectRecord(config.mcpServers) ?? readObjectRecord(config.mcp_servers) ?? {};
  }

  protected replaceRecords(config: Record<string, unknown>, servers: Record<string, unknown>): void {
    const existing = this.records(config);
    config.mcpServers = Object.fromEntries(
      Object.entries(servers).map(([name, server]) => {
        const stored = readObjectRecord(existing[name]) ?? {};
        const edited = readObjectRecord(server) ?? {};
        const cliFields = Object.entries(stored).filter(([field]) => !ANTIGRAVITY_EDITED_FIELDS.has(field));
        const keepsCwd = edited.command !== undefined && edited.cwd === undefined && stored.cwd !== undefined;
        return [
          name,
          {
            ...Object.fromEntries(cliFields),
            ...edited,
            ...(keepsCwd ? { cwd: stored.cwd } : {}),
          },
        ];
      }),
    );
  }

  protected async readUserRecords(): Promise<Record<string, unknown>> {
    const current = this.records(await readAntigravityMcpConfig(this.userFile()));
    if (Object.keys(current).length) return current;
    return this.records(
      await readAntigravityMcpConfig(path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json')),
    );
  }

  protected override buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      return super.buildServerConfig(input);
    }
    if (input.transport === 'http' || input.transport === 'sse') {
      if (!input.url?.trim()) {
        throw new AppError(`url is required for ${input.transport} MCP servers.`, {
          code: 'MCP_URL_REQUIRED',
          statusCode: 400,
        });
      }
      // `agy mcp add` writes `serverUrl` for HTTP MCP servers (and also reads `url`).
      return {
        serverUrl: input.url,
        ...(input.transport === 'sse' ? { transport: 'sse' } : {}),
        headers: input.headers ?? {},
      };
    }
    throw new AppError(`Unsupported transport type: ${input.transport}`, {
      code: 'MCP_TRANSPORT_UNSUPPORTED',
      statusCode: 400,
    });
  }

  protected override normalizeServerConfig(
    scope: McpScope,
    name: string,
    raw: unknown,
  ): ProviderMcpServer | null {
    const config = readObjectRecord(raw);
    if (!config) return null;
    const identity = { provider: this.provider, name, scope };
    const command = readOptionalString(config.command);
    if (command) {
      return {
        ...identity,
        transport: 'stdio',
        command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
        cwd: readOptionalString(config.cwd),
      };
    }
    // `agy` writes `serverUrl` and also accepts `url`.
    const url = readOptionalString(config.serverUrl) ?? readOptionalString(config.url);
    if (!url) return null;
    return {
      ...identity,
      transport: config.transport === 'sse' ? 'sse' : 'http',
      url,
      headers: readStringRecord(config.headers),
    };
  }
}
