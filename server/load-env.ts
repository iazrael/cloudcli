// Load environment variables from .env before other imports execute.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// This bootstrap cannot import shared/utils.ts: that module reads environment
// defaults during evaluation, before this file has loaded `.env`.
function getBootstrapApplicationRoot(importMetaUrl: string) {
  const moduleDirectory = path.dirname(fileURLToPath(importMetaUrl));
  let serverRoot = moduleDirectory;
  while (path.basename(serverRoot) !== 'server') {
    const parent = path.dirname(serverRoot);
    if (parent === serverRoot) throw new Error('Could not resolve server root');
    serverRoot = parent;
  }
  const parent = path.dirname(serverRoot);
  return path.basename(parent) === 'dist-server' ? path.dirname(parent) : parent;
}

// Resolve the repo/app root via the nearest /server folder so this file keeps finding the
// same top-level .env file from both /server/load-env.ts and /dist-server/server/load-env.js.
const APP_ROOT = getBootstrapApplicationRoot(import.meta.url);

type LoadEnvFilesOptions = {
  appRoot: string;
  env: NodeJS.ProcessEnv;
};

function readEnvFileInto(filePath: string, env: NodeJS.ProcessEnv, label: string): void {
  try {
    const envFile = fs.readFileSync(filePath, 'utf8');
    envFile.split('\n').forEach(line => {
      const trimmedLine = line.trim();
      if (trimmedLine && !trimmedLine.startsWith('#')) {
        const [rawKey, ...valueParts] = trimmedLine.split('=');
        const key = rawKey?.trim();
        if (key && valueParts.length > 0 && !env[key]) {
          env[key] = valueParts.join('=').trim();
        }
      }
    });
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error reading ${label} file:`, message);
    }
  }
}

/**
 * Loads `.env.worktree` first and `.env` second without overwriting variables
 * already present in `env`, giving explicit env > `.env.worktree` > `.env`.
 *
 * Consumers: `server/load-env.ts` bootstrap and unit tests.
 */
export function loadEnvFiles({ appRoot, env }: LoadEnvFilesOptions): void {
  readEnvFileInto(path.join(appRoot, '.env.worktree'), env, '.env.worktree');
  readEnvFileInto(path.join(appRoot, '.env'), env, '.env');
}

loadEnvFiles({ appRoot: APP_ROOT, env: process.env });

function isTruthyEnvFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

type RuntimeEnvironmentDefaultsOptions = {
  appRoot: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  isGitInstall: boolean;
};

/**
 * Applies default runtime data and engine storage paths before any module
 * opens SQLite or starts session watchers.
 *
 * In `git` checkouts (local dev / worktrees / smoke scripts), CloudCLI isolates
 * its own data directory and every provider's storage root under a local
 * sandbox by default so dev servers never overwrite `~/.cloudcli/` or write
 * sessions into the user's live engine directories. Set
 * `CLOUDCLI_DEV_SHARED_HOME=1` to opt back into the shared home directories.
 *
 * Consumers: `server/load-env.ts` bootstrap and unit tests.
 */
export function applyRuntimeEnvironmentDefaults({
  appRoot,
  env,
  homeDir,
  isGitInstall,
}: RuntimeEnvironmentDefaultsOptions): { devIsolated: boolean; dataDir: string } {
  const devIsolated = isGitInstall && !isTruthyEnvFlag(env.CLOUDCLI_DEV_SHARED_HOME);
  const explicitDataDir = env.CLOUDCLI_DATA_DIR?.trim();
  const explicitDbPath = env.DATABASE_PATH?.trim();

  const dataDir = explicitDataDir
    ? path.resolve(explicitDataDir)
    : devIsolated
      ? (explicitDbPath && explicitDbPath !== ':memory:'
        ? path.dirname(path.resolve(explicitDbPath))
        : path.join(appRoot, '.dev-runtime'))
      : path.join(homeDir, '.cloudcli');

  if (devIsolated && !explicitDataDir) {
    env.CLOUDCLI_DATA_DIR = dataDir;
  }

  if (!explicitDbPath) {
    env.DATABASE_PATH = path.join(dataDir, 'auth.db');
  }

  if (devIsolated) {
    const enginesRoot = path.join(dataDir, 'engines');
    const engineDefaults: Record<string, string> = {
      CLOUDCLI_ANTIGRAVITY_DATA_DIR: path.join(enginesRoot, 'antigravity', 'antigravity-cli'),
      ZCODE_STORAGE_DIR: path.join(enginesRoot, 'zcode'),
      CODEX_HOME: path.join(enginesRoot, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(enginesRoot, 'claude'),
      XDG_DATA_HOME: path.join(enginesRoot, 'xdg-data'),
      CLOUDCLI_CURSOR_DATA_DIR: path.join(enginesRoot, 'cursor'),
    };
    for (const [key, fallbackPath] of Object.entries(engineDefaults)) {
      if (!env[key]?.trim()) {
        env[key] = fallbackPath;
      }
    }
  }

  return { devIsolated, dataDir };
}

applyRuntimeEnvironmentDefaults({
  appRoot: APP_ROOT,
  env: process.env,
  homeDir: os.homedir(),
  isGitInstall: fs.existsSync(path.join(APP_ROOT, '.git')),
});
