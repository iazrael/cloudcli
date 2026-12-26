import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Router } from 'express';

import { appConfigDb } from '@/modules/database/index.js';
import type { SystemUpdateMode } from '@/shared/types.js';
import { IS_PLATFORM, readTextFile } from '@/shared/utils.js';

import { claimProcessLock, isProcessAlive, releaseProcessLock } from '../../../shared/processLock.js';

import { createKeepAwakeService } from './keep-awake.service.js';
import { createSystemRouter } from './system.routes.js';
import { createSystemUpdateService } from './system.service.js';

type SystemModuleOptions = {
  appRoot: string;
  installMode: 'git' | 'npm';
  isPlatform: boolean;
};

const CLOUDCLI_HOME = path.join(os.homedir(), '.cloudcli');
/** Held by `scripts/deploy.mjs`, which builds in the same checkout and restarts PM2 too. */
const DEPLOY_LOCK_PATH = path.join(CLOUDCLI_HOME, 'deploy.lock');
/** A hung fetch (credential prompt, dead network) must not stall the status route. */
const GIT_TIMEOUT_MS = 60 * 1000;
/** Interpolated into `pm2 restart <name>` by the updater's shell, so only plain names are accepted. */
const SAFE_PM2_APP_NAME = /^[\w.-]+$/;

// PM2 injects its process description into the environment; `pm_id` marks a
// supervised process and `name` is the app name the updater restarts.
function resolvePm2AppName(): string | null {
  if (process.env.pm_id === undefined) return null;
  const name = process.env.name;
  return name && SAFE_PM2_APP_NAME.test(name) ? name : null;
}

/** Source checkout a web deploy builds from; unset or empty means this install cannot deploy. */
function resolveSourceRepository(): string | null {
  const configured = process.env.CLOUDCLI_SOURCE_REPO?.trim();
  return configured ? configured : null;
}

function writeTextFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, content, 'utf8');
  fs.renameSync(temporaryPath, filePath);
}

/**
 * Where one installation keeps its update job, log and lock. Several can share
 * this home directory, and none may show or finish another one's update.
 */
function resolveUpdateDirectory(appRoot: string): string {
  const resolved = path.resolve(appRoot);
  const identity = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 12);
  return path.join(CLOUDCLI_HOME, 'updates', `${path.basename(resolved)}-${hash}`);
}

/** app_config key holding the keep-awake setting as `{ "enabled": boolean }`. */
const KEEP_AWAKE_SETTINGS_KEY = 'keep_awake_settings';

function readKeepAwakeEnabled(): boolean {
  const raw = appConfigDb.get(KEEP_AWAKE_SETTINGS_KEY);
  if (!raw) {
    return false;
  }

  try {
    return (JSON.parse(raw) as { enabled?: unknown }).enabled === true;
  } catch {
    return false;
  }
}

/** Whether an executable named `command` is on this process's PATH. */
function isCommandOnPath(command: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((directory) => {
    if (!directory) {
      return false;
    }
    try {
      fs.accessSync(path.join(directory, command), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Keeps this computer out of idle sleep while agents work, when the user opted in.
 *
 * Used by the providers module's runtime service, which holds it for the length
 * of every provider run, and by the server entrypoint, which loads the saved
 * setting at startup and releases the hold on shutdown. The system tests also
 * drive it on Linux to check these real adapters against real processes.
 */
export const keepAwakeService = createKeepAwakeService({
  platform: process.platform,
  serverPid: process.pid,
  isPlatform: IS_PLATFORM,
  // Microsoft's WSL kernels name themselves in their release ("...-Microsoft" on
  // WSL 1, "...-microsoft-standard-WSL2" on WSL 2), even under services that do
  // not get WSL's environment variables.
  isWsl: () => /microsoft/i.test(os.release()),
  commandExists: isCommandOnPath,
  spawnProcess: (command, args, options) => spawn(command, args, options),
  killProcessGroup: (pid) => {
    process.kill(-pid, 'SIGTERM');
  },
  readEnabled: readKeepAwakeEnabled,
  writeEnabled: (enabled) => appConfigDb.set(KEEP_AWAKE_SETTINGS_KEY, JSON.stringify({ enabled })),
  logInfo: (message) => console.log(message),
  logWarn: (message) => console.warn(message),
});

/**
 * Builds the authenticated system router for the server entrypoint using the
 * installation details it already resolves for health and startup metadata.
 */
export function createSystemModule(options: SystemModuleOptions): Router {
  const pm2AppName = resolvePm2AppName();
  const updateDirectory = resolveUpdateDirectory(options.appRoot);
  const statePath = path.join(updateDirectory, 'state.json');
  const logPath = path.join(updateDirectory, 'update.log');
  const lockPath = path.join(updateDirectory, 'update.lock');
  const repoRoot = resolveSourceRepository();

  const systemUpdateService = createSystemUpdateService({
    ...options,
    pm2AppName,
    statePath,
    logPath,
    repoRoot,
    pathExists: (filePath) => fs.existsSync(filePath),
    runGit: (args, cwd) => new Promise((resolve) => {
      execFile('git', args, {
        cwd: cwd ?? options.appRoot,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ exitCode, stdout: String(stdout), stderr: String(stderr || (error?.message ?? '')) });
      });
    }),
    readTextFile,
    writeTextFile,
    isProcessAlive,
    claimUpdateLock: () => claimProcessLock(lockPath),
    releaseUpdateLock: () => releaseProcessLock(lockPath),
    launchUpdater: (mode: SystemUpdateMode, installStrategy) => {
      // Always execute the runner bundled with the currently running installation
      // so the server and its updater share one protocol version; the source
      // checkout only supplies the code to build via `--repo`.
      const runnerScript = path.join(options.appRoot, 'scripts', 'self-update.mjs');
      if (!fs.existsSync(runnerScript)) {
        throw new Error(`Bundled update runner is missing: ${runnerScript}`);
      }
      const launcher = spawn(process.execPath, [
        runnerScript,
        'launch',
        '--root', options.appRoot,
        '--strategy', installStrategy,
        '--mode', mode,
        '--app', pm2AppName ?? '',
        '--state', statePath,
        '--log', logPath,
        '--deploy-lock', DEPLOY_LOCK_PATH,
        ...(installStrategy === 'fixed-runtime' && repoRoot ? ['--repo', repoRoot] : []),
      ], {
        cwd: options.appRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      launcher.unref();
    },
    now: () => new Date(),
  });

  return createSystemRouter(systemUpdateService, keepAwakeService);
}
