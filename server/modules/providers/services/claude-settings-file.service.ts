import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * What one Claude settings file holds, read the way the CLI reads it.
 *
 * `missing` means there is no such file. `invalid` means it exists but the CLI
 * would not load it either (unreadable, over its size cap, or not a JSON
 * object). Both carry an empty `settings` object, so one bad file never hides
 * the others.
 */
type ClaudeSettingsFile = {
  status: 'ok' | 'missing' | 'invalid';
  settings: AnyRecord;
};

// The CLI refuses to load a settings file larger than this (2 MB).
const MAX_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Decodes a settings file the way the CLI does: UTF-16LE when it starts with
 * that byte order mark, UTF-8 otherwise, without the leading BOM. Windows
 * editors and PowerShell often save one, and the CLI still applies such files.
 */
const decodeSettingsFile = (bytes: Buffer): string => {
  const isUtf16LittleEndian = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
  return bytes.toString(isUtf16LittleEndian ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
};

/**
 * The user's own settings file. The CLI reads it from `CLAUDE_CONFIG_DIR` when
 * that is an absolute path, and the server forwards its whole env to every CLI
 * it spawns, so the same override has to apply here.
 *
 * Consumers: `claude-settings-permissions.service.ts`,
 * `claude-model-restrictions.service.ts`, and `claude-configured-model.provider.ts`.
 */
export const resolveClaudeUserSettingsPath = (): string => {
  const configDirectory = process.env.CLAUDE_CONFIG_DIR?.trim();
  const baseDirectory = configDirectory && path.isAbsolute(configDirectory)
    ? configDirectory
    : path.join(os.homedir(), '.claude');
  return path.join(baseDirectory, 'settings.json');
};

/**
 * The administrator-managed settings file, at the fixed path the CLI uses per OS.
 *
 * Consumers: `claude-settings-permissions.service.ts` (permissions panel),
 * `claude-model-restrictions.service.ts` (model picker), and
 * `claude-configured-model.provider.ts` (configured default model).
 */
export const managedClaudeSettingsPath = (): string => {
  if (process.platform === 'darwin') {
    return '/Library/Application Support/ClaudeCode/managed-settings.json';
  }
  if (process.platform === 'win32') {
    return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  }
  return '/etc/claude-code/managed-settings.json';
};

/**
 * Reads one Claude settings file without ever throwing. CloudCLI only reads
 * these files; it never writes to them.
 *
 * Consumers: `claude-settings-permissions.service.ts`,
 * `claude-model-restrictions.service.ts`, and `claude-configured-model.provider.ts`.
 */
export async function readClaudeSettingsFile(filePath: string): Promise<ClaudeSettingsFile> {
  let content: string;
  try {
    if ((await stat(filePath)).size > MAX_SETTINGS_FILE_BYTES) {
      return { status: 'invalid', settings: {} };
    }
    content = decodeSettingsFile(await readFile(filePath));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'invalid', settings: {} };
  }

  // The CLI loads an empty or whitespace-only file as `{}`.
  if (!content.trim()) {
    return { status: 'ok', settings: {} };
  }

  let settings: AnyRecord | null;
  try {
    settings = readObjectRecord(JSON.parse(content));
  } catch {
    settings = null;
  }

  return settings ? { status: 'ok', settings } : { status: 'invalid', settings: {} };
}
