import os from 'node:os';
import path from 'node:path';

import type { ProviderSkillSource } from '@/shared/types.js';
import { SkillsProvider } from './skills.provider.js';

/**
 * Antigravity and ZCode both discover project skills, then the native per-user
 * library, then the shared library. Their installation directories differ.
 */
export abstract class NativeAndSharedSkillsProvider extends SkillsProvider {
  protected constructor(
    provider: 'antigravity' | 'zcode',
    private readonly nativeRoot: () => string,
    private readonly installInto: 'native' | 'shared',
  ) { super(provider); }

  private get sharedRoot(): string { return path.join(os.homedir(), '.agents', 'skills'); }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      { scope: 'project', rootDir: path.join(workspacePath, '.agents', 'skills'), commandPrefix: '/' },
      { scope: 'user', rootDir: this.nativeRoot(), commandPrefix: '/' },
      { scope: 'user', rootDir: this.sharedRoot, commandPrefix: '/' },
    ];
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: this.installInto === 'native' ? this.nativeRoot() : this.sharedRoot, commandPrefix: '/' };
  }
}
