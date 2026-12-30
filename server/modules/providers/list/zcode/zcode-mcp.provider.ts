import os from 'node:os';
import path from 'node:path';

import { NestedJsonMcpProvider } from '@/modules/providers/shared/mcp/nested-json-mcp.provider.js';
import { readJsonConfig, readObjectRecord } from '@/shared/utils.js';

/** ZCode provider registration; its native nested mcp.servers envelope preserves sibling settings. */
export class ZCodeMcpProvider extends NestedJsonMcpProvider {
  constructor() {
    super('zcode', ['zcode.json', '.zcode/config.json'], () => path.join(os.homedir(), '.zcode', 'cli', 'config.json'), false);
  }

  protected records(config: Record<string, unknown>): Record<string, unknown> {
    return readObjectRecord(readObjectRecord(config.mcp)?.servers) ?? {};
  }

  protected replaceRecords(config: Record<string, unknown>, servers: Record<string, unknown>): void {
    config.mcp = { ...readObjectRecord(config.mcp), servers };
  }

  protected async readUserRecords(): Promise<Record<string, unknown>> {
    return this.records(await readJsonConfig(this.userFile()).catch(() => ({})));
  }
}
