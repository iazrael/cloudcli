import { stat } from 'node:fs/promises';
import path from 'node:path';

import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import { AppError, readJsonConfig, readOptionalString, readStringArray, readStringRecord, writeJsonConfig } from '@/shared/utils.js';
import { McpProvider } from './mcp.provider.js';

/**
 * Shared file discovery, guarded writes and wire records for ZCode and Antigravity.
 * Each adapter owns its envelope and user config precedence; CLI paths are resolved
 * at use time so different installations or HOME overrides remain isolated.
 */
export abstract class NestedJsonMcpProvider extends McpProvider {
  protected constructor(
    provider: 'antigravity' | 'zcode',
    private readonly projectFiles: readonly [string, ...string[]],
    protected readonly userFile: () => string,
    private readonly supportsSse: boolean,
  ) {
    super(provider, {
      scopes: ['user', 'project'], transports: supportsSse ? ['stdio', 'http', 'sse'] : ['stdio', 'http'],
      supportsWorkingDirectory: false, supportsEnvVarIndirection: false,
    });
  }

  protected abstract records(config: Record<string, unknown>): Record<string, unknown>;
  protected abstract replaceRecords(config: Record<string, unknown>, servers: Record<string, unknown>): void;
  protected abstract readUserRecords(): Promise<Record<string, unknown>>;

  private async projectFile(root: string): Promise<string | undefined> {
    for (const file of this.projectFiles) {
      const candidate = path.join(root, file);
      if (await stat(candidate).then(s => s.isFile(), () => false)) return candidate;
    }
    return undefined;
  }

  protected async readScopedServers(scope: McpScope, root: string): Promise<Record<string, unknown>> {
    if (scope !== 'project') return this.readUserRecords();
    const file = await this.projectFile(root);
    if (!file) return {};
    try {
      return this.records(await readJsonConfig(file));
    } catch (error) {
      console.warn('[NestedJsonMcpProvider] Could not parse project MCP config:', {
        file,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  protected async writeScopedServers(scope: McpScope, root: string, servers: Record<string, unknown>): Promise<void> {
    const file = scope === 'project'
      ? await this.projectFile(root) ?? path.join(root, this.projectFiles[0])
      : this.userFile();
    if (scope === 'project') this.assertPathSecurity(file, root);
    const config = await readJsonConfig(file);
    this.replaceRecords(config, servers);
    await writeJsonConfig(file, config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', { code: 'MCP_COMMAND_REQUIRED', statusCode: 400 });
      }
      return { command: input.command, args: input.args ?? [], env: input.env ?? {} };
    }
    if (input.transport === 'http' || (this.supportsSse && input.transport === 'sse')) {
      if (!input.url?.trim()) {
        throw new AppError(`url is required for ${input.transport} MCP servers.`, { code: 'MCP_URL_REQUIRED', statusCode: 400 });
      }
      return { url: input.url, headers: input.headers ?? {} };
    }
    throw new AppError(`Unsupported transport type: ${input.transport}`, { code: 'MCP_TRANSPORT_UNSUPPORTED', statusCode: 400 });
  }

  protected normalizeServerConfig(scope: McpScope, name: string, raw: unknown): ProviderMcpServer | null {
    if (!raw || typeof raw !== 'object') return null;
    const config = raw as Record<string, unknown>;
    const identity = { provider: this.provider, name, scope };
    if (typeof config.command === 'string') {
      const command = config.command.trim();
      return command ? {
        ...identity, transport: 'stdio', command, args: readStringArray(config.args),
        env: readStringRecord(config.env), cwd: readOptionalString(config.cwd),
      } : null;
    }
    if (typeof config.url !== 'string' || !config.url.trim()) return null;
    return {
      ...identity, transport: this.supportsSse && config.transport === 'sse' ? 'sse' : 'http',
      url: config.url.trim(), headers: readStringRecord(config.headers),
    };
  }
}
