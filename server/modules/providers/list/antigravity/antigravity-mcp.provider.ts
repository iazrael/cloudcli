import os from 'node:os';
import path from 'node:path';

import { NestedJsonMcpProvider } from '@/modules/providers/shared/mcp/nested-json-mcp.provider.js';
import { readJsonConfig, readObjectRecord } from '@/shared/utils.js';

/** Antigravity provider registration; agy 1.1+ writes only the new config path, but reads the legacy one. */
export class AntigravityMcpProvider extends NestedJsonMcpProvider {
  constructor() {
    super('antigravity', ['.gemini/mcp_config.json', 'mcp_config.json', '.antigravity/mcp_config.json'],
      () => path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'), true);
  }

  protected records(config: Record<string, unknown>): Record<string, unknown> {
    return readObjectRecord(config.mcpServers) ?? readObjectRecord(config.mcp_servers) ?? {};
  }

  protected replaceRecords(config: Record<string, unknown>, servers: Record<string, unknown>): void {
    config.mcpServers = servers;
  }

  protected async readUserRecords(): Promise<Record<string, unknown>> {
    const current = this.records(await readJsonConfig(this.userFile()));
    if (Object.keys(current).length) return current;
    return this.records(await readJsonConfig(path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json')));
  }
}
