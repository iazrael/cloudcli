import path from 'node:path';

import { NativeAndSharedSkillsProvider } from '../../shared/skills/native-and-shared-skills.provider.js';
import { getZCodeStorageDir } from './zcode-data-root.js';

/** ZCode discovers its native library first, but installs into the shared skill directory. */
export class ZCodeSkillsProvider extends NativeAndSharedSkillsProvider {
  constructor() {
    super('zcode', () => path.join(getZCodeStorageDir(), 'skills'), 'shared');
  }
}
