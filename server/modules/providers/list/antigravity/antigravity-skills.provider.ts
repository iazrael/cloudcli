import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import {
  addUniqueProviderSkillSource,
  listFoldersUpToGitRoot,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

import { getAntigravityDataRoot, getAntigravitySkillsRoot } from './antigravity-data-root.js';
import { tryResolveEnginePath } from './antigravity-engine-path.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';

const PLUGIN_LIST_TIMEOUT_MS = 5_000;
/** Project customization folders accepted by the Antigravity CLI. */
const PROJECT_CUSTOMIZATION_DIRS = ['.agents', '.agent', '_agents', '_agent'] as const;

type AntigravityPluginListReader = (workspacePath: string) => Promise<string | null>;

function readPluginsFromCli(workspacePath: string): Promise<string | null> {
  const enginePath = tryResolveEnginePath();
  if (!enginePath) return Promise.resolve(null);
  const cwd = fsSync.existsSync(workspacePath) ? workspacePath : undefined;
  return new Promise((resolve) => {
    execFile(
      enginePath,
      ['plugin', 'list', '--json'],
      {
        cwd,
        env: buildAntigravitySubprocessEnv(),
        timeout: PLUGIN_LIST_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Antigravity skills discovery and global skill installer.
 * Discovers enabled CLI plugin skills (`agy plugin list --json`), workspace
 * customization roots walking up to the nearest git root, and all user roots;
 * installs managed global skills into `~/.gemini/config/skills`.
 * Consumers: `AntigravityProvider` and Antigravity unit tests.
 */
export class AntigravitySkillsProvider extends SkillsProvider {
  private readonly readPluginList: AntigravityPluginListReader;

  constructor(readPluginList: AntigravityPluginListReader = readPluginsFromCli) {
    super('antigravity');
    this.readPluginList = readPluginList;
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();

    for (const pluginSource of await this.listPluginSources(workspacePath)) {
      addUniqueProviderSkillSource(sources, seenRootDirs, pluginSource);
    }

    for (const folder of await listFoldersUpToGitRoot(workspacePath)) {
      for (const customizationDir of PROJECT_CUSTOMIZATION_DIRS) {
        addUniqueProviderSkillSource(sources, seenRootDirs, {
          scope: 'project',
          rootDir: path.join(folder, customizationDir, 'skills'),
          commandPrefix: '/',
        });
      }
    }

    for (const rootDir of [
      getAntigravitySkillsRoot(),
      path.join(os.homedir(), '.gemini', 'skills'),
      path.join(getAntigravityDataRoot(), 'skills'),
      path.join(os.homedir(), '.agents', 'skills'),
    ]) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: 'user',
        rootDir,
        commandPrefix: '/',
      });
    }

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: getAntigravitySkillsRoot(),
      commandPrefix: '/',
    };
  }

  /**
   * Queries `agy plugin list --json` for enabled plugins whose folders contain
   * `skills/`. Disabled plugins, missing CLI binaries, or malformed output
   * degrade cleanly to an empty list without hiding filesystem skills.
   */
  private async listPluginSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const stdout = await this.readPluginList(workspacePath).catch(() => null);
    if (!stdout) return [];

    let plugins: unknown;
    try {
      plugins = JSON.parse(stdout);
    } catch {
      return [];
    }
    if (!Array.isArray(plugins)) return [];

    return plugins.flatMap((entry): ProviderSkillSource[] => {
      const plugin = readObjectRecord(entry);
      const pluginDir = readOptionalString(plugin?.path);
      const name = readOptionalString(plugin?.name);
      if (plugin?.enabled !== true || !name || !pluginDir || !path.isAbsolute(pluginDir)) {
        return [];
      }
      return [{
        scope: 'plugin',
        rootDir: path.join(pluginDir, 'skills'),
        commandPrefix: '/',
        recursive: true,
        pluginName: name,
        pluginId: name,
      }];
    });
  }
}
