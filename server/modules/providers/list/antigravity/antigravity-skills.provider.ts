import { NativeAndSharedSkillsProvider } from '../../shared/skills/native-and-shared-skills.provider.js';
import { getAntigravitySkillsRoot } from './antigravity-data-root.js';

/** agy discovers shared skills but installs into its own per-user config. */
export class AntigravitySkillsProvider extends NativeAndSharedSkillsProvider {
  constructor() {
    super('antigravity', getAntigravitySkillsRoot, 'native');
  }
}
