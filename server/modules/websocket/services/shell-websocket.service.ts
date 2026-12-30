import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import { resolveCodexCliLaunchSpec } from '@/modules/providers/index.js';
import { isRetiredProvider, PROVIDER_RETIRED_MESSAGE } from '@/shared/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';
import { getCloudCliDataDir, parseIncomingJsonObject, stripAnsiSequences } from '@/shared/utils.js';

type ShellLaunchMode = 'interactive' | 'command' | 'agent';

type ShellIncomingMessage = {
  type?: string;
  mode?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  isPlainShell?: boolean;
  forceRestart?: boolean;
  bypassPermissions?: boolean;
  colorScheme?: string;
};

type ShellColorScheme = 'light' | 'dark';

type PtySessionEntry = {
  pty: IPty;
  ws: WebSocket | null;
  buffer: string[];
  timeoutId: NodeJS.Timeout | null;
  // When the pty last showed signs of life (ms since the epoch): its latest
  // output, or the moment its client detached if that came later. A detached
  // pty is only ended once it has been quiet for the whole timeout.
  lastActivityAt: number;
  principalKey: string;
  projectPath: string;
  knownPaths: Set<string>;
  sessionId: string | null;
  // The app theme a Claude CLI in this pty was launched for; null for any other
  // program. A running CLI keeps its launch-time colours, so a reattaching
  // client needs this, not its own current theme, to know if they differ.
  claudeColorScheme: ShellColorScheme | null;
};

const ptySessionsMap = new Map<string, PtySessionEntry>();
// How long a detached pty may go without output before it is ended.
const PTY_SESSION_TIMEOUT = 30 * 60 * 1000;
const SHELL_URL_PARSE_BUFFER_LIMIT = 32768;
const TRAILING_URL_PUNCTUATION_REGEX = /[)\]}>.,;:!?]+$/;

/**
 * Decides whether a shell init's `initialCommand` is a provider login flow:
 * `agy`, `claude ... /login`, `claude setup-token`, `codex login`,
 * `zcode login`, `opencode auth login`. Login shells
 * must always start a fresh PTY instead of reconnecting to a retained one —
 * a retained login CLI can be stuck in a dead OAuth/state screen, and then
 * every login click would silently reconnect to that broken process.
 * Consumed by handleShellConnection in this module and by the websocket tests.
 */
export function isLoginShellCommand(initialCommand: string | null | undefined): boolean {
  if (!initialCommand) {
    return false;
  }
  const command = initialCommand.trim();
  return command === 'agy' || command.includes('login') || command.includes('setup-token');
}

function normalizeDetectedUrl(url: string): string | null {
  const cleanedUrl = url.trim().replace(TRAILING_URL_PUNCTUATION_REGEX, '');
  if (!cleanedUrl) {
    return null;
  }

  try {
    const parsedUrl = new URL(cleanedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return null;
    }
    return parsedUrl.toString();
  } catch {
    return null;
  }
}

function extractUrlsFromText(value: string): string[] {
  const directMatches = value.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/gi) ?? [];

  // Terminal width can split a URL across lines, so valid URL characters on
  // immediately following lines are joined before the URL is validated.
  const wrappedMatches: string[] = [];
  const urlContinuationPattern = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;
  const lines = value.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex].trim();
    const startMatch = line.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/i);
    if (!startMatch) {
      continue;
    }

    let combinedUrl = startMatch[0];
    let continuationIndex = lineIndex + 1;
    while (continuationIndex < lines.length) {
      const continuation = lines[continuationIndex].trim();
      if (!continuation || !urlContinuationPattern.test(continuation)) {
        break;
      }
      combinedUrl += continuation;
      continuationIndex += 1;
    }

    wrappedMatches.push(combinedUrl);
  }

  return Array.from(new Set([...directMatches, ...wrappedMatches]));
}

/**
 * Tells the client which app theme the Claude CLI in its pty was launched for,
 * so the Shell can suggest a restart once the app theme no longer matches it.
 * Clients that predate this frame ignore unknown frame types.
 */
function sendClaudeColorScheme(ws: WebSocket, colorScheme: ShellColorScheme | null): void {
  if (colorScheme && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'claude_theme', colorScheme }));
  }
}

function shouldAutoOpenUrlFromOutput(value: string): boolean {
  const normalizedOutput = value.toLowerCase();
  return (
    normalizedOutput.includes("browser didn't open") ||
    normalizedOutput.includes('open this url') ||
    normalizedOutput.includes('continue in your browser') ||
    normalizedOutput.includes('press enter to open') ||
    normalizedOutput.includes('open_url:')
  );
}

type CodexCliCommandSpec = {
  command: string;
  prefixArgs: string[];
};

type ShellFsOperations = Pick<typeof fs, 'statSync' | 'accessSync' | 'realpathSync'>;

type ShellWebSocketDependencies = {
  /** Checks the persisted owner before attaching a PTY, independent of client-supplied provider. */
  isRetiredSessionIdentity?: (sessionId: string) => boolean;
  resolveProviderSessionId: (
    sessionId: string,
    provider: string,
  ) => string | null | undefined;
  spawnPty?: typeof pty.spawn;
  resolveCodexCli?: () => CodexCliCommandSpec | null;
  fsOps?: ShellFsOperations;
};

/**
 * Reads a string field from untyped payloads and falls back when absent.
 */
function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Reads a boolean field from untyped payloads and falls back when absent.
 */
function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Reads a finite number field from untyped payloads and falls back when absent.
 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Reads the app theme the Shell tab is painted in. Older clients send none and
 * anything unexpected is ignored, which keeps the launch exactly as before.
 */
function readColorScheme(value: unknown): ShellColorScheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_.\-:]+$/;
const MIN_TERMINAL_DIMENSION = 1;
const MAX_TERMINAL_DIMENSION = 500;

function clampTerminalDimension(value: number, fallback: number): number {
  const rounded = Math.floor(value);
  if (!Number.isFinite(rounded) || rounded < MIN_TERMINAL_DIMENSION) {
    return fallback;
  }
  return Math.min(rounded, MAX_TERMINAL_DIMENSION);
}

/**
 * Resolves the canonical launch mode from explicit `mode` payloads while keeping
 * older clients (which only sent `isPlainShell`, `initialCommand`, and `provider`)
 * working without behavioral drift.
 */
function resolveShellLaunchMode(message: ShellIncomingMessage): ShellLaunchMode {
  const explicitMode = readString(message.mode);
  if (
    explicitMode === 'interactive' ||
    explicitMode === 'command' ||
    explicitMode === 'agent'
  ) {
    return explicitMode;
  }

  const initialCommand = readString(message.initialCommand).trim();
  const hasSession = readBoolean(message.hasSession);
  const provider = readString(message.provider, 'claude');
  const legacyPlain =
    readBoolean(message.isPlainShell) ||
    (Boolean(initialCommand) && !hasSession) ||
    provider === 'plain-shell';

  if (legacyPlain) {
    return initialCommand.length > 0 ? 'command' : 'interactive';
  }

  return 'agent';
}

/**
 * Extracts a server-verified principal key from the authenticated upgrade request
 * so PTY sessions cannot be shared or hijacked across different users.
 */
function readShellPrincipalKey(request?: AuthenticatedWebSocketRequest): string {
  const user = request?.user;
  if (!user) {
    return 'local';
  }
  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return `user:${String(user.id)}`;
  }
  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return `user:${String(user.userId)}`;
  }
  if (typeof user.username === 'string' && user.username.trim().length > 0) {
    return `username:${user.username.trim()}`;
  }
  return 'local';
}

const EXPECTED_SHELL_PROBE_ERROR_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ELOOP',
]);

const DEFINITIVE_MISSING_DIR_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const PERMISSION_DIR_ERROR_CODES = new Set(['EACCES', 'EPERM']);

function readErrnoCode(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function isExecutableRegularFile(
  candidatePath: string,
  fsOps: ShellFsOperations = fs,
): boolean {
  if (!candidatePath || candidatePath.includes('\0') || !path.isAbsolute(candidatePath)) {
    return false;
  }
  try {
    const stats = fsOps.statSync(candidatePath);
    if (!stats.isFile()) {
      return false;
    }
    fsOps.accessSync(candidatePath, fs.constants.X_OK);
    return true;
  } catch (error) {
    const code = readErrnoCode(error);
    if (!code || !EXPECTED_SHELL_PROBE_ERROR_CODES.has(code)) {
      console.warn(
        `[WARN] Unexpected filesystem error probing shell candidate "${candidatePath}":`,
        error,
      );
    }
    return false;
  }
}

/**
 * Picks a trusted interactive shell binary and interactive flags for the host OS
 * without wrapping through `bash -c` or injecting `cd` commands.
 */
function resolveInteractiveShellSpec(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = os.platform(),
  fsOps: ShellFsOperations = fs,
): { shell: string; args: string[] } {
  if (platform === 'win32') {
    const pathKey = getPathEnvKey(env);
    const pathEntries = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      const pwshCandidate = path.join(dir, 'pwsh.exe');
      try {
        if (fsOps.statSync(pwshCandidate).isFile()) {
          return { shell: pwshCandidate, args: ['-NoLogo'] };
        }
      } catch (error) {
        const code = readErrnoCode(error);
        if (!code || !EXPECTED_SHELL_PROBE_ERROR_CODES.has(code)) {
          console.warn(
            `[WARN] Unexpected filesystem error probing Windows shell candidate "${pwshCandidate}":`,
            error,
          );
        }
      }
    }
    return { shell: 'powershell.exe', args: ['-NoLogo'] };
  }

  const configuredShell = (env.SHELL ?? '').trim();
  for (const candidate of [configuredShell, '/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (isExecutableRegularFile(candidate, fsOps)) {
      return { shell: candidate, args: ['-i'] };
    }
  }
  return { shell: '/bin/sh', args: ['-i'] };
}

type DirectoryValidationResult =
  | { ok: true; realPath: string }
  | {
      ok: false;
      reason: 'invalid_input' | 'not_found' | 'permission_denied' | 'io_error';
      message: string;
    };

/**
 * Validates that the target directory exists on disk and resolves symlinks before
 * any PTY lookup, reconnect, or spawn takes place, distinguishing missing paths
 * from permission or transient I/O errors so live PTYs are never killed on transient faults.
 */
function resolveValidatedProjectDirectory(
  rawProjectPath: unknown,
  mode: ShellLaunchMode,
  fsOps: ShellFsOperations = fs,
): DirectoryValidationResult {
  let targetPath: string;
  if (typeof rawProjectPath === 'string') {
    if (rawProjectPath.includes('\0')) {
      return { ok: false, reason: 'invalid_input', message: 'Invalid project path' };
    }
    const trimmed = rawProjectPath.trim();
    if (!trimmed) {
      if (mode !== 'command') {
        return { ok: false, reason: 'invalid_input', message: 'Invalid project path' };
      }
      targetPath = process.cwd();
    } else {
      targetPath = trimmed;
    }
  } else if (rawProjectPath === undefined || rawProjectPath === null) {
    if (mode !== 'command') {
      return { ok: false, reason: 'invalid_input', message: 'Invalid project path' };
    }
    targetPath = process.cwd();
  } else {
    return { ok: false, reason: 'invalid_input', message: 'Invalid project path' };
  }

  const resolved = path.resolve(targetPath);
  try {
    const stats = fsOps.statSync(resolved);
    if (!stats.isDirectory()) {
      return { ok: false, reason: 'not_found', message: 'Invalid project path' };
    }
    return { ok: true, realPath: fsOps.realpathSync(resolved) };
  } catch (error) {
    const code = readErrnoCode(error);
    if (code && DEFINITIVE_MISSING_DIR_ERROR_CODES.has(code)) {
      return { ok: false, reason: 'not_found', message: 'Invalid project path' };
    }
    if (code && PERMISSION_DIR_ERROR_CODES.has(code)) {
      console.warn(
        `[WARN] Permission denied validating shell project directory "${resolved}":`,
        error,
      );
      return {
        ok: false,
        reason: 'permission_denied',
        message: 'Permission denied for project path',
      };
    }
    console.error(
      `[ERROR] Unexpected filesystem error validating shell project directory "${resolved}":`,
      error,
    );
    return {
      ok: false,
      reason: 'io_error',
      message: 'Temporary filesystem error while checking project path',
    };
  }
}

/**
 * Resolves the deepest still-existing ancestor directory via `fs.realpathSync`
 * and re-attaches the missing relative tail, so deleted paths under symlinked
 * roots (such as `/tmp` -> `/private/tmp` on macOS) still match `realProjectPath`.
 */
function resolveBestEffortRealPath(
  targetPath: string,
  fsOps: ShellFsOperations = fs,
): string {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const tailSegments: string[] = [];

  while (true) {
    try {
      const realCurrent = fsOps.realpathSync(current);
      return tailSegments.length > 0
        ? path.join(realCurrent, ...tailSegments.reverse())
        : realCurrent;
    } catch (error) {
      const code = readErrnoCode(error);
      if (!code || !DEFINITIVE_MISSING_DIR_ERROR_CODES.has(code)) {
        console.warn(
          `[WARN] Unexpected filesystem error resolving ancestor realpath for "${current}":`,
          error,
        );
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tailSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function isCanonicalDirectoryDefinitivelyGone(
  canonicalPath: string,
  fsOps: ShellFsOperations = fs,
): boolean {
  try {
    const stats = fsOps.statSync(canonicalPath);
    return !stats.isDirectory();
  } catch (error) {
    const code = readErrnoCode(error);
    return Boolean(code && DEFINITIVE_MISSING_DIR_ERROR_CODES.has(code));
  }
}

function cleanupInvalidatedDirectorySessions(
  rawProjectPath: unknown,
  principalKey: string,
  fsOps: ShellFsOperations = fs,
): void {
  if (typeof rawProjectPath !== 'string' || !rawProjectPath.trim() || rawProjectPath.includes('\0')) {
    return;
  }
  const trimmed = rawProjectPath.trim();
  const resolvedCandidate = path.resolve(trimmed);
  const bestEffortReal = resolveBestEffortRealPath(resolvedCandidate, fsOps);

  for (const [key, entry] of ptySessionsMap.entries()) {
    if (entry.principalKey !== principalKey) {
      continue;
    }
    if (
      entry.projectPath === resolvedCandidate ||
      entry.projectPath === bestEffortReal ||
      entry.knownPaths.has(trimmed) ||
      entry.knownPaths.has(resolvedCandidate) ||
      entry.knownPaths.has(bestEffortReal)
    ) {
      // A deleted historical symlink alias must NOT kill a PTY whose canonical
      // real directory still exists on disk — only prune the stale aliases.
      if (!isCanonicalDirectoryDefinitivelyGone(entry.projectPath, fsOps)) {
        for (const staleAlias of [trimmed, resolvedCandidate, bestEffortReal]) {
          if (staleAlias !== entry.projectPath) {
            entry.knownPaths.delete(staleAlias);
          }
        }
        continue;
      }

      if (entry.timeoutId) {
        clearTimeout(entry.timeoutId);
      }
      entry.pty.kill();
      ptySessionsMap.delete(key);
    }
  }
}

function buildPtySessionKey(params: {
  principalKey: string;
  realProjectPath: string;
  mode: ShellLaunchMode;
  provider: string;
  sessionId: string | null;
  initialCommand: string;
}): string {
  const { principalKey, realProjectPath, mode, provider, sessionId, initialCommand } = params;
  if (mode === 'interactive') {
    return `${principalKey}::${realProjectPath}::interactive`;
  }
  if (mode === 'command') {
    const commandDigest = createHash('sha256').update(initialCommand).digest('hex');
    return `${principalKey}::${realProjectPath}::command::${commandDigest}`;
  }
  return `${principalKey}::${realProjectPath}::agent::${provider}::${sessionId ?? 'default'}`;
}

/**
 * Runs `fallback` when `primary` exits non-zero. Windows PTYs are wrapped in
 * Windows PowerShell 5.1, which has no `||`, so the fallback is spelled per
 * platform. Consumed by the resume builders in SHELL_PROVIDER_CLI.
 */
function withExitFallback(primary: string, fallback: string): string {
  return os.platform() === 'win32'
    ? `${primary}; if ($LASTEXITCODE -ne 0) { ${fallback} }`
    : `${primary} || ${fallback}`;
}

/**
 * Interactive CLI integration per provider for the standalone shell: the
 * display name shown in the welcome banner, the command that launches a
 * fresh interactive CLI, and (when the CLI supports resuming) a builder that
 * derives the resume command from the provider-native session id.
 *
 * zcode has no known resume flag today (its runtime is the app-server
 * protocol, not CLI flags), so it always launches a fresh interactive CLI.
 * `agy`'s bare invocation is classified as a login command by
 * isLoginShellCommand, so a fresh antigravity shell restarts its PTY on
 * reconnect — resume-mode shells (with --conversation) reattach normally.
 * Providers without an entry fall back to claude, matching the chat gateway
 * default. Consumed by buildShellCommand and the init welcome banner.
 */
const SHELL_PROVIDER_CLI: Record<string, {
  name: string;
  launch: string;
  resume?: (resumeSessionId: string, extraArgs: string) => string;
}> = {
  claude: {
    name: 'Claude',
    launch: 'claude',
    resume: (id, extraArgs) => withExitFallback(`claude --resume "${id}"${extraArgs}`, `claude${extraArgs}`),
  },
  codex: {
    name: 'Codex',
    launch: 'codex',
    resume: (id) => withExitFallback(`codex resume "${id}"`, 'codex'),
  },
  opencode: {
    name: 'OpenCode',
    launch: 'opencode',
    resume: (id) => `opencode --session "${id}"`,
  },
  zcode: {
    name: 'ZCode',
    launch: 'zcode',
  },
  antigravity: {
    name: 'Antigravity',
    launch: 'agy',
    resume: (id) => `agy --conversation "${id}"`,
  },
};

function resolveResumeSessionId(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const provider = readString(message.provider, 'claude');

  if (!hasSession || !sessionId) {
    return '';
  }

  let resumeSessionId: string | null | undefined;
  try {
    resumeSessionId = dependencies.resolveProviderSessionId(sessionId, provider);
  } catch (error) {
    console.error('Failed to resolve provider session ID:', error);
    resumeSessionId = undefined;
  }

  const resolvedSessionId = resumeSessionId === undefined ? sessionId : resumeSessionId;
  if (!resolvedSessionId || !SAFE_SESSION_ID_PATTERN.test(resolvedSessionId)) {
    return '';
  }

  return resolvedSessionId;
}

type ShellLaunch = {
  command: string;
  /**
   * Whether the command starts a Claude CLI that paints in the app's colour
   * scheme, so a later theme toggle can be applied by restarting it.
   */
  claudeFollowsAppTheme: boolean;
};

/**
 * Formats a resolved Codex CLI launch spec for execution inside the platform's
 * shell (`powershell.exe -Command` on Windows, `bash -c` elsewhere). PowerShell
 * treats a leading quoted string as a string literal unless preceded by `&`.
 */
function formatCodexCliInvocation(
  spec: CodexCliCommandSpec,
  platform: NodeJS.Platform = os.platform(),
): string {
  const quotedTokens = [spec.command, ...spec.prefixArgs].map((token) => quoteShellArgument(token, platform));
  return platform === 'win32' ? `& ${quotedTokens.join(' ')}` : quotedTokens.join(' ');
}

/**
 * Rewrites a leading bare `codex` command (such as `codex login` from the
 * settings modal) to invoke the resolved bundled or `CODEX_CLI_PATH` CLI so
 * login works without a global `codex` binary on PATH.
 */
function rewriteCodexShellCommand(
  command: string,
  resolveCodexCli: () => CodexCliCommandSpec | null,
): string {
  const trimmed = command.trimStart();
  if (!/^codex(?=$|\s)/.test(trimmed)) {
    return command;
  }
  const spec = resolveCodexCli();
  if (!spec) {
    return command;
  }
  return trimmed.replace(/^codex(?=$|\s)/, () => formatCodexCliInvocation(spec));
}

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */
function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
  projectPath: string
): ShellLaunch {
  const hasSession = readBoolean(message.hasSession);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider, 'claude');
  const resumeSessionId = resolveResumeSessionId(message, dependencies);
  const resolveCodexCli = dependencies.resolveCodexCli ?? (() => null);
  const mode = resolveShellLaunchMode(message);

  const otherProgram = (command: string): ShellLaunch => ({ command, claudeFollowsAppTheme: false });

  if (mode === 'command' || mode === 'interactive') {
    return otherProgram(rewriteCodexShellCommand(initialCommand, resolveCodexCli));
  }

  const integration = SHELL_PROVIDER_CLI[provider] ?? SHELL_PROVIDER_CLI.claude;

  // Launching with the flag is what unlocks "bypass permissions" in the CLI's
  // own approval flow; resuming must carry it through as well.
  const bypassFlag = readBoolean(message.bypassPermissions) && provider === 'claude'
    ? ' --dangerously-skip-permissions'
    : '';

  if (provider === 'codex') {
    if (resumeSessionId) {
      const codexSpec = resolveCodexCli();
      const codexCommand = codexSpec ? formatCodexCliInvocation(codexSpec) : 'codex';
      return otherProgram(withExitFallback(`${codexCommand} resume "${resumeSessionId}"`, codexCommand));
    }
    return otherProgram(rewriteCodexShellCommand(initialCommand || integration.launch, resolveCodexCli));
  }

  if (provider !== 'claude') {
    // Non-Claude CLIs have no theme flag to honor; launch as before.
    if (resumeSessionId && integration.resume) {
      return otherProgram(integration.resume(resumeSessionId, ''));
    }
    return otherProgram(initialCommand || integration.launch);
  }

  const theme = buildClaudeThemeLaunch(readColorScheme(message.colorScheme), projectPath);
  const launchFlags = `${bypassFlag}${theme.flag}`;
  if (resumeSessionId) {
    const command = os.platform() === 'win32'
      ? `claude --resume "${resumeSessionId}"${launchFlags}; if ($LASTEXITCODE -ne 0) { claude${launchFlags} }`
      : `claude --resume "${resumeSessionId}"${launchFlags} || claude${launchFlags}`;
    return { command, claudeFollowsAppTheme: theme.followsAppTheme };
  }
  if (initialCommand) {
    // A caller's own command (e.g. `claude /login`) is launched as given.
    return otherProgram(initialCommand);
  }
  return { command: `claude${launchFlags}`, claudeFollowsAppTheme: theme.followsAppTheme };
}

// Claude Code's built-in theme ids (the `/theme` picker of CLI 2.1.280). A
// `custom:<slug>` theme is valid too; any other value is ignored by the CLI.
const CLAUDE_THEME_IDS = new Set([
  'auto',
  'dark',
  'light',
  'dark-daltonized',
  'light-daltonized',
  'dark-ansi',
  'light-ansi',
]);

// Dark themes and their light counterparts. A light theme, `auto` (it asks the
// terminal for its background, which xterm answers from the live theme) or a
// custom theme is the user's own choice and is left alone.
const LIGHT_CLAUDE_THEME_BY_DARK_THEME = new Map([
  ['dark', 'light'],
  ['dark-daltonized', 'light-daltonized'],
  ['dark-ansi', 'light-ansi'],
]);

// The CLI refuses settings files over 2 MiB, so a bigger one holds no theme it
// would use. The legacy global config (`~/.claude.json`) is not a settings file
// and can grow to several MB; its cap is only there so a huge file is never
// pulled into the server's memory.
const MAX_CLAUDE_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Reads a config file only when it is a regular, non-empty file of sane size,
 * else returns null. The project can be a cloned repository whose
 * `.claude/settings.local.json` is a symlink to a FIFO or to a device such as
 * /dev/zero: reading one would stall the server's event loop or exhaust its
 * memory. `statSync` follows the symlink without opening the target. Empty
 * files are skipped too: they hold no theme, and kernel pseudo-files (procfs,
 * tracefs) report a size of 0 even when a read would block.
 */
function readRegularConfigFile(filePath: string, maxBytes = MAX_CLAUDE_SETTINGS_FILE_BYTES): string | null {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Reads the `theme` key of one Claude config file. A missing, unreadable,
 * special (FIFO, device) or unparsable file, or a value the CLI would reject,
 * counts as unset.
 */
function readClaudeThemeFile(filePath: string, maxBytes: number): string | null {
  const text = readRegularConfigFile(filePath, maxBytes);
  if (text === null) {
    return null;
  }
  try {
    const config: unknown = JSON.parse(text);
    const theme = config && typeof config === 'object' ? (config as Record<string, unknown>).theme : undefined;
    if (typeof theme !== 'string') {
      return null;
    }
    return CLAUDE_THEME_IDS.has(theme) || theme.startsWith('custom:') ? theme : null;
  } catch {
    return null;
  }
}

/**
 * Finds the theme Claude Code would start with in `projectPath`, read-only and
 * in the CLI's own order: local, project and user settings, then the legacy
 * global config key, then its "dark" default. Managed settings are not read:
 * they outrank `--settings`, so no flag could change their theme anyway.
 */
function resolveClaudeTheme(projectPath: string): string {
  const configDirOverride = process.env.CLAUDE_CONFIG_DIR;
  const configHome = configDirOverride || path.join(os.homedir(), '.claude');
  const legacyGlobalConfigPath = path.join(configHome, '.config.json');
  const configFiles: Array<[string, number]> = [
    [path.join(projectPath, '.claude', 'settings.local.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(projectPath, '.claude', 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(configHome, 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [
      fs.existsSync(legacyGlobalConfigPath)
        ? legacyGlobalConfigPath
        : path.join(configDirOverride || os.homedir(), '.claude.json'),
      MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES,
    ],
  ];

  for (const [filePath, maxBytes] of configFiles) {
    const theme = readClaudeThemeFile(filePath, maxBytes);
    if (theme) {
      return theme;
    }
  }
  return 'dark';
}

let hasLoggedThemeSettingsFileError = false;

/**
 * Returns a settings file that holds only `{"theme": theme}`, writing it when
 * it is missing or differs. It lives in the app's own data folder
 * (`~/.cloudcli`, like the chat assets); the user's Claude config is never
 * written. The write goes through a temp file and a rename, so a CLI starting
 * at the same time never reads half a file. Returns null, and logs once, when
 * the file cannot be written (a read-only home, say): the launch then simply
 * goes ahead without a theme.
 */
function ensureClaudeThemeSettingsFile(theme: string): string | null {
  const contents = `${JSON.stringify({ theme })}\n`;
  let tempPath: string | null = null;
  try {
    const filePath = path.join(getCloudCliDataDir(), `claude-shell-theme-${theme}.json`);
    // Anything but the expected regular file is replaced; the rename never
    // opens what it replaces.
    if (readRegularConfigFile(filePath) !== contents) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      tempPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, contents);
      fs.renameSync(tempPath, filePath);
    }
    return filePath;
  } catch (error) {
    if (tempPath) {
      // Asynchronous and unchecked: cleaning up must not throw into the launch.
      fs.rm(tempPath, { force: true }, () => undefined);
    }
    if (!hasLoggedThemeSettingsFileError) {
      hasLoggedThemeSettingsFileError = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Shell: cannot write the Claude theme settings file, launching without it: ${message}`);
    }
    return null;
  }
}

/**
 * Quotes one argument for the shell that runs the launch command. bash takes
 * everything between single quotes literally, so a `'` closes the quote, adds
 * an escaped one and reopens it. PowerShell (win32) single quotes are literal
 * too, backslashes included; a quote is doubled, and PowerShell also treats
 * the typographic single quotes as quote characters.
 */
function quoteShellArgument(value: string, platform: NodeJS.Platform = os.platform()): string {
  if (platform === 'win32') {
    return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type ClaudeThemeLaunch = {
  flag: string;
  /** Whether the CLI will paint in the app's colour scheme. */
  followsAppTheme: boolean;
};

/**
 * Claude Code paints its own colours in its own theme, dark by default, so in
 * a light Shell tab its prompt rows became dark bands. Only a light tab gets a
 * flag, and only when the user's theme is a dark one: it is swapped for the
 * matching light variant. `--settings` applies it to this launch only. It is
 * given a file path rather than inline JSON because PowerShell strips the
 * JSON's double quotes when it passes an argument to a native program.
 *
 * The CLI follows the app theme when it gets that flag, when a dark tab runs a
 * dark theme, and with `auto` (it asks the terminal, which xterm answers from
 * the live theme). A light or custom theme the user chose, or a flag that
 * could not be written, paints the same in either app theme, so restarting
 * after a toggle would change nothing.
 */
function buildClaudeThemeLaunch(colorScheme: ShellColorScheme | null, projectPath: string): ClaudeThemeLaunch {
  if (!colorScheme) {
    return { flag: '', followsAppTheme: false };
  }
  const userTheme = resolveClaudeTheme(projectPath);
  if (userTheme === 'auto') {
    return { flag: '', followsAppTheme: true };
  }
  const lightTheme = LIGHT_CLAUDE_THEME_BY_DARK_THEME.get(userTheme);
  if (!lightTheme) {
    return { flag: '', followsAppTheme: false };
  }
  if (colorScheme === 'dark') {
    return { flag: '', followsAppTheme: true };
  }
  const settingsPath = ensureClaudeThemeSettingsFile(lightTheme);
  return settingsPath
    ? { flag: ` --settings ${quoteShellArgument(settingsPath)}`, followsAppTheme: true }
    : { flag: '', followsAppTheme: false };
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const resolvedKey = Object.keys(env).find((envKey) => envKey.toLowerCase() === key.toLowerCase());
  return resolvedKey ? env[resolvedKey] : undefined;
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

function prioritizeUserNpmGlobalBin(env: NodeJS.ProcessEnv): { key: string; value: string | undefined } {
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey];
  if (!currentPath) {
    return { key: pathKey, value: currentPath };
  }

  const delimiter = path.delimiter;
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const npmPrefix = readEnvValue(env, 'npm_config_prefix');
  const appData = readEnvValue(env, 'APPDATA');
  const candidates = [
    npmPrefix || '',
    npmPrefix ? path.join(npmPrefix, 'bin') : '',
    appData ? path.join(appData, 'npm') : '',
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
    path.join(os.homedir(), '.npm-global', 'bin'),
  ].filter(Boolean);

  const normalizedPathEntries = pathEntries.map((entry) => os.platform() === 'win32' ? entry.toLowerCase() : entry);
  const preferredEntries = candidates.filter((candidate, index) => {
    const normalizedCandidate = os.platform() === 'win32' ? candidate.toLowerCase() : candidate;
    return (
      candidates.indexOf(candidate) === index &&
      normalizedPathEntries.includes(normalizedCandidate)
    );
  });

  if (preferredEntries.length === 0) {
    return { key: pathKey, value: currentPath };
  }

  const normalizedPreferredEntries = preferredEntries.map((entry) =>
    os.platform() === 'win32' ? entry.toLowerCase() : entry
  );

  const value = [
    ...preferredEntries,
    ...pathEntries.filter((entry) => {
      const normalizedEntry = os.platform() === 'win32' ? entry.toLowerCase() : entry;
      return !normalizedPreferredEntries.includes(normalizedEntry);
    }),
  ].join(delimiter);

  return { key: pathKey, value };
}

/**
 * Arms the timer that ends a detached pty once it has been quiet for
 * PTY_SESSION_TIMEOUT. Output does not touch the timer: it only moves
 * `lastActivityAt`, and the timer re-arms itself for the time still left when
 * it finds the pty was active in the meantime. That keeps the per-chunk cost of
 * a busy pty at a single timestamp write.
 */
function scheduleDetachedPtyCleanup(
  ptySessionKey: string,
  session: PtySessionEntry,
  delayMs: number
): void {
  session.timeoutId = setTimeout(() => {
    // A reconnect may win just as this timer becomes runnable. Re-check the
    // active socket so a queued cleanup can never kill a reattached PTY.
    if (ptySessionsMap.get(ptySessionKey) !== session || session.ws !== null) {
      return;
    }

    // Capped at the full timeout so a clock that jumped backwards cannot keep
    // the pty alive for longer than one extra timeout.
    const remainingMs = Math.min(
      PTY_SESSION_TIMEOUT - (Date.now() - session.lastActivityAt),
      PTY_SESSION_TIMEOUT
    );
    if (remainingMs > 0) {
      scheduleDetachedPtyCleanup(ptySessionKey, session, remainingMs);
      return;
    }

    console.log(
      `[INFO] Ending detached shell session after ${PTY_SESSION_TIMEOUT / 60000} minutes without a client or output: project=${session.projectPath} session=${session.sessionId ?? 'default'}`
    );
    session.pty.kill();
    ptySessionsMap.delete(ptySessionKey);
  }, delayMs);
  session.timeoutId.unref?.();
}

function detachSocketFromSession(ws: WebSocket, currentKey: string | null): void {
  if (!currentKey) {
    return;
  }
  const session = ptySessionsMap.get(currentKey);
  if (!session || session.ws !== ws) {
    return;
  }
  session.ws = null;
  if (session.timeoutId) {
    clearTimeout(session.timeoutId);
  }
  session.lastActivityAt = Date.now();
  scheduleDetachedPtyCleanup(currentKey, session, PTY_SESSION_TIMEOUT);
}

/**
 * Used by this module's websocket gateway to connect the standalone Shell UI
 * to a retained PTY while keeping process lifecycle ownership on the server.
 */
export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies,
  request?: AuthenticatedWebSocketRequest,
): void {
  console.log('[INFO] Shell websocket connected');

  const principalKey = readShellPrincipalKey(request);
  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let initRevision = 0;
  let pendingLaunch: { frames: ShellIncomingMessage[]; bytes: number } | null = null;
  function flushPendingLaunch(): void {
    const frames = pendingLaunch?.frames ?? [];
    pendingLaunch = null;
    for (const frame of frames) {
      if (frame.type === 'input') shellProcess?.write(readString(frame.data));
      else shellProcess?.resize(
        clampTerminalDimension(readNumber(frame.cols, 80), 80),
        clampTerminalDimension(readNumber(frame.rows, 24), 24),
      );
    }
  }
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        const revision = ++initRevision;
        pendingLaunch = null;
        const fsOps = dependencies.fsOps ?? fs;
        const mode = resolveShellLaunchMode(data);
        const ownerSessionId = mode === 'agent' ? readString(data.sessionId) : '';
        // The retired settings UI sent the login command without a provider id.
        // Match that exact managed command, never inspect input typed in a plain shell.
        const retiredLogin = mode === 'command' && readString(data.initialCommand).trim() === 'cursor-agent login';
        if (retiredLogin || (mode !== 'interactive' && isRetiredProvider(data.provider))
          || (ownerSessionId && dependencies.isRetiredSessionIdentity?.(ownerSessionId))) {
          ws.send(JSON.stringify({ type: 'error', code: 'PROVIDER_RETIRED', message: PROVIDER_RETIRED_MESSAGE }));
          return;
        }
        const rawProjectPath = data.projectPath;
        const dirValidation = resolveValidatedProjectDirectory(rawProjectPath, mode, fsOps);
        if (!dirValidation.ok) {
          if (dirValidation.reason === 'not_found') {
            cleanupInvalidatedDirectorySessions(rawProjectPath, principalKey, fsOps);
          }
          ws.send(JSON.stringify({ type: 'error', message: dirValidation.message }));
          return;
        }
        const realProjectPath = dirValidation.realPath;
        const trimmedProjectPath =
          typeof rawProjectPath === 'string' ? rawProjectPath.trim() : '';

        const displayProjectPath = readString(rawProjectPath).trim() || realProjectPath;
        const rawSessionId = readString(data.sessionId) || null;
        const sessionId = mode === 'agent' ? rawSessionId : null;
        if (mode === 'agent' && sessionId && !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        const hasSession = mode === 'agent' ? readBoolean(data.hasSession) : false;
        const provider = mode === 'agent' ? readString(data.provider, 'claude') : 'plain-shell';
        const initialCommand = mode === 'interactive' ? '' : readString(data.initialCommand);
        if (mode === 'command' && !initialCommand.trim()) {
          ws.send(JSON.stringify({ type: 'error', message: 'Missing shell command' }));
          return;
        }

        const forceRestart = readBoolean(data.forceRestart);
        const colorScheme = readColorScheme(data.colorScheme);

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        const isLoginCommand = mode === 'command' && isLoginShellCommand(initialCommand);
        const nextSessionKey = buildPtySessionKey({
          principalKey,
          realProjectPath,
          mode,
          provider,
          sessionId,
          initialCommand,
        });

        let launchDependencies = dependencies;
        const needsCodex = provider === 'codex' || (mode === 'command' && /^codex(?=$|\s)/.test(initialCommand.trimStart()));
        if (needsCodex && !dependencies.resolveCodexCli && (isLoginCommand || forceRestart || !ptySessionsMap.has(nextSessionKey))) {
          const selection = resolveCodexCliLaunchSpec();
          const waiting = selection instanceof Promise;
          if (waiting) {
            // Don't route new-terminal keystrokes to a previous PTY.
            if (ptySessionKey) detachSocketFromSession(ws, ptySessionKey);
            shellProcess = null;
            pendingLaunch = { frames: [], bytes: 0 };
          }
          const spec = waiting ? await selection : selection;
          if (revision !== initRevision || ws.readyState !== WebSocket.OPEN) return;
          if (waiting) {
            const currentDirectory = resolveValidatedProjectDirectory(rawProjectPath, mode, fsOps);
            if (!currentDirectory.ok || currentDirectory.realPath !== realProjectPath) {
              pendingLaunch = null;
              ws.send(JSON.stringify({ type: 'error', message: 'The project directory changed while starting the shell.' }));
              return;
            }
            if (ownerSessionId && dependencies.isRetiredSessionIdentity?.(ownerSessionId)) {
              pendingLaunch = null;
              ws.send(JSON.stringify({ type: 'error', code: 'PROVIDER_RETIRED', message: PROVIDER_RETIRED_MESSAGE }));
              return;
            }
          }
          launchDependencies = { ...dependencies, resolveCodexCli: () => spec };
        }
        if (ptySessionKey && ptySessionKey !== nextSessionKey) {
          detachSocketFromSession(ws, ptySessionKey);
        }
        ptySessionKey = nextSessionKey;

        if (isLoginCommand || forceRestart) {
          const oldSession = ptySessionsMap.get(ptySessionKey);
          if (oldSession) {
            if (oldSession.timeoutId) {
              clearTimeout(oldSession.timeoutId);
            }
            oldSession.pty.kill();
            ptySessionsMap.delete(ptySessionKey);
          }
        }

        const termCols = clampTerminalDimension(readNumber(data.cols, 80), 80);
        const termRows = clampTerminalDimension(readNumber(data.rows, 24), 24);
        const hasExplicitDimensions = data.cols !== undefined || data.rows !== undefined;

        const existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession) {
          if (trimmedProjectPath) {
            existingSession.knownPaths.add(trimmedProjectPath);
            existingSession.knownPaths.add(path.resolve(trimmedProjectPath));
          }
          shellProcess = existingSession.pty;
          if (existingSession.timeoutId) {
            clearTimeout(existingSession.timeoutId);
            existingSession.timeoutId = null;
          }

          ws.send(
            JSON.stringify({
              type: 'output',
              data: '\x1b[36m[Reconnected to existing session]\x1b[0m\r\n',
            })
          );

          if (existingSession.buffer.length > 0) {
            existingSession.buffer.forEach((bufferedData) => {
              ws.send(
                JSON.stringify({
                  type: 'output',
                  data: bufferedData,
                })
              );
            });
          }

          existingSession.ws = ws;
          if (hasExplicitDimensions) {
            try {
              existingSession.pty.resize(termCols, termRows);
            } catch (resizeError) {
              console.warn('[WARN] Failed to resize reconnected PTY:', resizeError);
            }
          }
          sendClaudeColorScheme(ws, existingSession.claudeColorScheme);
          flushPendingLaunch();
          return;
        }

        const prioritizedPath = prioritizeUserNpmGlobalBin(process.env);

        let shell: string;
        let shellArgs: string[];
        let claudeColorScheme: ShellColorScheme | null = null;
        let resumeSessionId = '';

        if (mode === 'interactive') {
          const interactiveSpec = resolveInteractiveShellSpec(process.env, os.platform(), fsOps);
          shell = interactiveSpec.shell;
          shellArgs = interactiveSpec.args;
        } else {
          const normalizedInit: ShellIncomingMessage = {
            ...data,
            mode,
            hasSession,
            provider,
            initialCommand,
          };
          const launchSpec = buildShellCommand(
            normalizedInit,
            launchDependencies,
            realProjectPath,
          );
          resumeSessionId = mode === 'agent' ? resolveResumeSessionId(normalizedInit, dependencies) : '';
          claudeColorScheme = launchSpec.claudeFollowsAppTheme ? colorScheme : null;
          shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
          shellArgs =
            os.platform() === 'win32'
              ? ['-Command', launchSpec.command]
              : ['-c', launchSpec.command];
        }

        const spawnedPty = (dependencies.spawnPty ?? pty.spawn)(shell, shellArgs, {
          name: 'xterm-256color',
          cols: termCols,
          rows: termRows,
          cwd: realProjectPath,
          env: {
            ...process.env,
            [prioritizedPath.key]: prioritizedPath.value,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            FORCE_COLOR: '3',
            // rxvt's "foreground;background" palette indices (15 = white, 0 = black).
            // Programs that cannot query the terminal (vim, Claude Code's "auto"
            // theme before its OSC 11 reply arrives) read it to pick light or dark.
            ...(colorScheme ? { COLORFGBG: colorScheme === 'light' ? '0;15' : '15;0' } : {}),
          },
        });
        shellProcess = spawnedPty;

        const sessionKeyForPty = ptySessionKey;
        const knownPaths = new Set<string>([realProjectPath]);
        if (trimmedProjectPath) {
          knownPaths.add(trimmedProjectPath);
          knownPaths.add(path.resolve(trimmedProjectPath));
        }
        ptySessionsMap.set(sessionKeyForPty, {
          pty: spawnedPty,
          ws,
          buffer: [],
          timeoutId: null,
          lastActivityAt: Date.now(),
          principalKey,
          projectPath: realProjectPath,
          knownPaths,
          sessionId,
          claudeColorScheme,
        });

        spawnedPty.onData((chunk) => {
          const session = ptySessionsMap.get(sessionKeyForPty);
          if (!session || session.pty !== spawnedPty) {
            return;
          }

          // Output counts as activity, so a detached pty that is still working
          // is not ended; see scheduleDetachedPtyCleanup.
          session.lastActivityAt = Date.now();

          if (session.buffer.length < 5000) {
            session.buffer.push(chunk);
          } else {
            session.buffer.shift();
            session.buffer.push(chunk);
          }

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            let outputData = chunk;

            if (mode !== 'interactive') {
              const cleanChunk = stripAnsiSequences(chunk);
              urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);

              outputData = outputData.replace(
                /OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g,
                '[INFO] Opening in browser: $1'
              );

              const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
                const normalizedUrl = normalizeDetectedUrl(detectedUrl);
                if (!normalizedUrl) {
                  return;
                }

                const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
                if (isNewUrl) {
                  announcedAuthUrls.add(normalizedUrl);
                  session.ws?.send(
                    JSON.stringify({
                      type: 'auth_url',
                      url: normalizedUrl,
                      autoOpen,
                    })
                  );
                }
              };

              const normalizedDetectedUrls = extractUrlsFromText(urlDetectionBuffer)
                .map((url) => normalizeDetectedUrl(url))
                .filter((url): url is string => Boolean(url));

              const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
                (url, _, urls) =>
                  !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
              );

              dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

              if (
                shouldAutoOpenUrlFromOutput(cleanChunk) &&
                dedupedDetectedUrls.length > 0
              ) {
                const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                  current.length > longest.length ? current : longest
                );
                emitAuthUrl(bestUrl, true);
              }
            }

            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: outputData,
              })
            );
          }
        });

        spawnedPty.onExit((exitCode) => {
          const session = ptySessionsMap.get(sessionKeyForPty);
          if (session && session.pty !== spawnedPty) {
            return;
          }

          if (session && session.ws && session.ws.readyState === WebSocket.OPEN) {
            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: `\r\n\x1b[33mProcess exited with code ${exitCode.exitCode}${
                  exitCode.signal != null ? ` (${exitCode.signal})` : ''
                }\x1b[0m\r\n`,
              })
            );
            session.ws.send(
              JSON.stringify({
                type: 'exit',
                exitCode: exitCode.exitCode,
                signal: exitCode.signal ?? null,
              })
            );
          }

          if (session?.timeoutId) {
            clearTimeout(session.timeoutId);
          }

          ptySessionsMap.delete(sessionKeyForPty);
          if (shellProcess === spawnedPty) {
            shellProcess = null;
          }
        });

        let welcomeMsg = `\x1b[36mStarting terminal in: ${displayProjectPath}\x1b[0m\r\n`;
        if (mode === 'agent') {
          const providerName = (SHELL_PROVIDER_CLI[provider] ?? SHELL_PROVIDER_CLI.claude).name;
          welcomeMsg = hasSession && resumeSessionId
            ? `\x1b[36mResuming ${providerName} session ${resumeSessionId} in: ${displayProjectPath}\x1b[0m\r\n`
            : `\x1b[36mStarting new ${providerName} session in: ${displayProjectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          })
        );
        sendClaudeColorScheme(ws, claudeColorScheme);
        flushPendingLaunch();
        return;
      }

      if (pendingLaunch && (data.type === 'input' || data.type === 'resize')) {
        const bytes = data.type === 'input' ? Buffer.byteLength(readString(data.data)) : 0;
        // Bound unauthenticated-size-independent memory during a cold version
        // check; a normal key/paste and resize sequence stays ordered.
        if (pendingLaunch.frames.length >= 1024 || pendingLaunch.bytes + bytes > 1024 * 1024) {
          ws.send(JSON.stringify({ type: 'error', message: 'Terminal input buffer is full while starting.' }));
          return;
        }
        pendingLaunch.frames.push(data);
        pendingLaunch.bytes += bytes;
        return;
      }

      if (data.type === 'input') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : null;
        if (
          shellProcess &&
          activeSession &&
          activeSession.ws === ws &&
          activeSession.pty === shellProcess
        ) {
          shellProcess.write(readString(data.data));
        }
        return;
      }

      if (data.type === 'resize') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : null;
        if (
          shellProcess &&
          activeSession &&
          activeSession.ws === ws &&
          activeSession.pty === shellProcess
        ) {
          shellProcess.resize(
            clampTerminalDimension(readNumber(data.cols, 80), 80),
            clampTerminalDimension(readNumber(data.rows, 24), 24),
          );
        }
      }
    } catch (error) {
      pendingLaunch = null;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          })
        );
      }
    }
  });

  ws.on('close', () => {
    ++initRevision;
    pendingLaunch = null;
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session) {
      return;
    }

    // Mobile networks can deliver an old socket's close after its replacement
    // has attached. Only the socket that currently owns the PTY may detach it.
    if (session.ws !== ws) {
      return;
    }

    session.ws = null;
    if (session.timeoutId) {
      clearTimeout(session.timeoutId);
    }

    // The quiet period starts at the detach: output from before it does not
    // shorten the time a client has to come back.
    session.lastActivityAt = Date.now();
    scheduleDetachedPtyCleanup(ptySessionKey, session, PTY_SESSION_TIMEOUT);
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
