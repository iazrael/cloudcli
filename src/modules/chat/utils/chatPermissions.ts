import type { ChatMessage, ClaudePermissionSuggestion, PermissionGrantResult } from '@/shared/types';
import { getClaudeSettings, saveClaudePermissions } from '@/modules/chat/utils/chatStorage';

type PermissionToolTargetSummary = {
  summary: string;
  description?: string;
  isOutsideWorkspace: boolean;
  isMonospace: boolean;
};

const MAX_SUMMARY_LENGTH = 500;

function toInputRecord(input: unknown): Record<string, unknown> | null {
  if (!input) return null;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return null;
}

function readFirstNonEmptyString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function readPositiveInt(record: Record<string, unknown> | null, keys: readonly string[]): number | null {
  if (!record) return null;
  for (const key of keys) {
    const raw = record[key];
    const num = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
    if (Number.isInteger(num) && num > 0) return num;
  }
  return null;
}

function normalizePosixPath(rawPath: string): string | null {
  const unified = rawPath.trim().replace(/\\/g, '/');
  const isPosixAbsolute = unified.startsWith('/');
  const driveMatch = /^[a-zA-Z]:\//.exec(unified);
  if (!isPosixAbsolute && !driveMatch) return null;

  const prefix = driveMatch ? driveMatch[0].slice(0, 2).toLowerCase() : '';
  const body = driveMatch ? unified.slice(2) : unified;
  const segments: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return `${prefix}/${segments.join('/')}`;
}

function isPathOutsideWorkspace(targetPath: string, workspacePath?: string | null): boolean {
  if (!workspacePath) return false;
  const normalizedTarget = normalizePosixPath(targetPath);
  const normalizedWorkspace = normalizePosixPath(workspacePath);
  if (!normalizedTarget || !normalizedWorkspace) return false;
  if (normalizedTarget === normalizedWorkspace) return false;
  if (normalizedWorkspace === '/' || normalizedWorkspace.endsWith(':/')) return false;
  return !normalizedTarget.startsWith(`${normalizedWorkspace}/`);
}

function readContextLocationPath(context: unknown): string | null {
  const record = toInputRecord(context);
  if (!record || !Array.isArray(record.locations)) return null;
  for (const entry of record.locations) {
    const location = toInputRecord(entry);
    const candidate = readFirstNonEmptyString(location, ['path', 'filePath', 'file_path']);
    if (candidate) return candidate;
  }
  return null;
}

function truncateSummary(text: string): string {
  return text.length > MAX_SUMMARY_LENGTH ? `${text.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : text;
}

function formatLineRangeSuffix(record: Record<string, unknown> | null): string {
  const startLine = readPositiveInt(record, ['StartLine', 'start_line', 'startLine']);
  const endLine = readPositiveInt(record, ['EndLine', 'end_line', 'endLine']);
  if (startLine !== null && endLine !== null && endLine >= startLine) {
    return `:${startLine}-${endLine}`;
  }
  if (startLine !== null) {
    return `:${startLine}`;
  }
  const offset = readPositiveInt(record, ['offset']);
  const limit = readPositiveInt(record, ['limit']);
  if (offset !== null && limit !== null) {
    return `:${offset}-${offset + limit - 1}`;
  }
  return '';
}

/**
 * Extracts a concise, user-facing summary of what a non-MCP tool permission
 * request targets (file path, shell command, search pattern, URL) and whether
 * a file/directory target falls outside the active workspace.
 */
export function summarizePermissionToolTarget(
  _toolName: string,
  input: unknown,
  context?: unknown,
  workspacePath?: string | null,
): PermissionToolTargetSummary | null {
  const record = toInputRecord(input);
  const description = readFirstNonEmptyString(record, ['toolSummary', 'description', 'Description']) ?? undefined;

  const command = readFirstNonEmptyString(record, ['CommandLine', 'command', 'cmd']);
  if (command) {
    const commandCwd = readFirstNonEmptyString(record, ['cwd', 'Cwd', 'workdir']);
    return {
      summary: truncateSummary(command),
      description,
      isOutsideWorkspace: commandCwd ? isPathOutsideWorkspace(commandCwd, workspacePath) : false,
      isMonospace: true,
    };
  }

  const pattern = readFirstNonEmptyString(record, ['pattern', 'Pattern', 'Query', 'query']);
  const filePath = readFirstNonEmptyString(record, [
    'file_path',
    'filePath',
    'Path',
    'path',
    'TargetFile',
    'AbsolutePath',
    'notebook_path',
    'DirectoryPath',
    'SearchDirectory',
  ]) ?? readContextLocationPath(context);

  if (pattern && filePath) {
    return {
      summary: truncateSummary(`${pattern} · ${filePath}`),
      description,
      isOutsideWorkspace: isPathOutsideWorkspace(filePath, workspacePath),
      isMonospace: true,
    };
  }

  if (filePath) {
    return {
      summary: truncateSummary(`${filePath}${formatLineRangeSuffix(record)}`),
      description,
      isOutsideWorkspace: isPathOutsideWorkspace(filePath, workspacePath),
      isMonospace: true,
    };
  }

  if (pattern) {
    return {
      summary: truncateSummary(pattern),
      description,
      isOutsideWorkspace: false,
      isMonospace: true,
    };
  }

  const url = readFirstNonEmptyString(record, ['url', 'Url']);
  if (url) {
    return {
      summary: truncateSummary(url),
      description,
      isOutsideWorkspace: false,
      isMonospace: true,
    };
  }

  const contextTitle = readFirstNonEmptyString(toInputRecord(context), ['title']);
  if (contextTitle) {
    return {
      summary: truncateSummary(contextTitle),
      description,
      isOutsideWorkspace: false,
      isMonospace: false,
    };
  }

  return null;
}

export function buildClaudeToolPermissionEntry(toolName?: string, toolInput?: unknown) {
  if (!toolName) return null;
  if (toolName !== 'Bash') return toolName;

  let parsed: unknown = toolInput;
  if (typeof toolInput === 'string') {
    try {
      parsed = JSON.parse(toolInput) as unknown;
    } catch {
      return toolName;
    }
  }

  const command = parsed && typeof parsed === 'object' && 'command' in parsed && typeof parsed.command === 'string'
    ? parsed.command.trim()
    : '';
  if (!command) return toolName;

  const tokens = command.split(/\s+/);
  if (tokens.length === 0) return toolName;

  if (tokens[0] === 'git' && tokens[1]) {
    return `Bash(${tokens[0]} ${tokens[1]}:*)`;
  }
  return `Bash(${tokens[0]}:*)`;
}

export function formatToolInputForDisplay(input: unknown) {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

export function getClaudePermissionSuggestion(
  message: ChatMessage | null | undefined,
  provider: string,
): ClaudePermissionSuggestion | null {
  if (provider !== 'claude') return null;
  if (!message?.toolResult?.isError) return null;

  const toolName = message?.toolName;
  const entry = buildClaudeToolPermissionEntry(toolName, message.toolInput);
  if (!entry) return null;

  const settings = getClaudeSettings();
  const isAllowed = settings.allowedTools.includes(entry);
  return { toolName: toolName || 'UnknownTool', entry, isAllowed };
}

export function grantClaudeToolPermission(entry: string | null): PermissionGrantResult {
  if (!entry) return { success: false };

  const settings = getClaudeSettings();
  const alreadyAllowed = settings.allowedTools.includes(entry);
  const nextAllowed = alreadyAllowed ? settings.allowedTools : [...settings.allowedTools, entry];
  const nextDisallowed = settings.disallowedTools.filter((tool) => tool !== entry);
  const updatedSettings = {
    ...settings,
    allowedTools: nextAllowed,
    disallowedTools: nextDisallowed,
  };

  saveClaudePermissions({
    allowedTools: nextAllowed,
    disallowedTools: nextDisallowed,
  });
  return { success: true, alreadyAllowed, updatedSettings };
}
