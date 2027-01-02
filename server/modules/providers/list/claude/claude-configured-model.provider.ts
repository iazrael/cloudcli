import path from 'node:path';

import {
  managedClaudeSettingsPath,
  readClaudeSettingsFile,
  resolveClaudeUserSettingsPath,
} from '@/modules/providers/services/claude-settings-file.service.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/** The alias that names no model of its own; a setting that holds it configures nothing. */
const DEFAULT_MODEL_ALIAS = 'default';

type ClaudeConfiguredModelFields = {
  model?: string;
  envModel?: string;
};

/** Reads the two places one settings file can name a model, or nothing when missing or invalid. */
async function readConfiguredModelFields(filePath: string): Promise<ClaudeConfiguredModelFields> {
  const { status, settings } = await readClaudeSettingsFile(filePath);
  if (status !== 'ok') {
    return {};
  }
  return {
    model: readOptionalString(settings.model),
    envModel: readOptionalString(readObjectRecord(settings.env)?.ANTHROPIC_MODEL),
  };
}

/**
 * The model the Claude CLI starts a session with when it is given none: the
 * one the user configured, or undefined when they configured nothing.
 *
 * Precedence matches the CLI: `ANTHROPIC_MODEL` in settings `env`, then
 * `ANTHROPIC_MODEL` in the inherited environment, then `model` in settings.
 * Among files, server-managed `remote-settings.json` (cached next to the
 * user's settings) wins over administrator-installed `managed-settings.json`,
 * which wins over project `.claude/settings.local.json`, then project
 * `.claude/settings.json`, then the user's `settings.json`.
 *
 * `managedSettingsPath` is only overridden by tests, which cannot write to the
 * OS-managed path.
 *
 * Consumers: `claude-runtime.provider.ts` and `claude-side-question.provider.ts`
 * so the picker's "Default" honors the user's configured model instead of
 * forcing `--model default` (which bypasses settings on gateways).
 */
export async function readClaudeConfiguredModel(
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
  managedSettingsPath: string = managedClaudeSettingsPath(),
): Promise<string | undefined> {
  const userSettingsPath = resolveClaudeUserSettingsPath();
  const filePaths = [
    path.join(path.dirname(userSettingsPath), 'remote-settings.json'),
    managedSettingsPath,
    ...(cwd
      ? [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json')]
      : []),
    userSettingsPath,
  ];
  const files = await Promise.all(filePaths.map(readConfiguredModelFields));

  const configured = files.find((file) => file.envModel)?.envModel
    ?? readOptionalString(environment.ANTHROPIC_MODEL)
    ?? files.find((file) => file.model)?.model;

  return configured && configured !== DEFAULT_MODEL_ALIAS ? configured : undefined;
}
