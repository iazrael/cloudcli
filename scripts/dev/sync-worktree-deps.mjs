#!/usr/bin/env node
/**
 * Fast worktree dependency sync for `nexus.config.json` `postCreate` & `postMerge`.
 *
 * Zero-dependency (Node built-ins only) because `postCreate` runs before
 * `node_modules` exists in a newly created worktree.
 *
 * - `post-create`: on macOS with a fresh main-repo `node_modules` matching this
 *   worktree's `package-lock.json`, clones via APFS copy-on-write (`cp -Rc`)
 *   and re-runs `fix-node-pty.js` + `husky`; otherwise falls back to `npm ci`.
 * - `post-merge`: skips `npm ci` when `node_modules` is already fresh for
 *   `package-lock.json`; otherwise runs `npm ci`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STAMP_FILENAME = '.cloudcli-lock-stamp.json';
const NPM_CI_ARGS = ['ci', '--include=dev', '--no-audit', '--no-fund', '--prefer-offline'];

export function computeLockSha256(lockPath) {
  if (!fs.existsSync(lockPath)) return null;
  return createHash('sha256').update(fs.readFileSync(lockPath)).digest('hex');
}

export function currentRuntimeStamp(lockSha256, runtime = {}) {
  return {
    lockSha256,
    nodeModulesAbi: runtime.nodeModulesAbi ?? process.versions.modules,
    platform: runtime.platform ?? process.platform,
    arch: runtime.arch ?? process.arch,
  };
}

export function writeStamp(nodeModulesDir, lockSha256, runtime = {}) {
  try {
    const stampPath = path.join(nodeModulesDir, STAMP_FILENAME);
    fs.writeFileSync(stampPath, `${JSON.stringify(currentRuntimeStamp(lockSha256, runtime), null, 2)}\n`);
  } catch (error) {
    console.warn(`[deps] 无法写入校验标记：${error instanceof Error ? error.message : String(error)}`);
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Verifies whether `repoDir/node_modules` is already up to date for
 * `expectedLockSha256` and the current Node ABI / OS / CPU.
 *
 * Uses the fast `.cloudcli-lock-stamp.json` marker when present; otherwise
 * bootstraps by checking every non-optional package in `package-lock.json`
 * against `node_modules/.package-lock.json` (version, integrity, resolved)
 * and stamping the directory on match.
 */
export function isNodeModulesFresh(repoDir, expectedLockSha256, runtime = {}) {
  if (!expectedLockSha256) return false;
  const nodeModulesDir = path.join(repoDir, 'node_modules');
  const hiddenLockPath = path.join(nodeModulesDir, '.package-lock.json');
  if (!fs.existsSync(hiddenLockPath)) return false;

  const expected = currentRuntimeStamp(expectedLockSha256, runtime);
  const stampPath = path.join(nodeModulesDir, STAMP_FILENAME);
  if (fs.existsSync(stampPath)) {
    const stamp = readJsonSafe(stampPath);
    return Boolean(
      stamp
      && stamp.lockSha256 === expected.lockSha256
      && stamp.nodeModulesAbi === expected.nodeModulesAbi
      && stamp.platform === expected.platform
      && stamp.arch === expected.arch,
    );
  }

  // Bootstrap check for an existing `npm ci`'d node_modules that predates the stamp.
  const rootLock = readJsonSafe(path.join(repoDir, 'package-lock.json'));
  const nmLock = readJsonSafe(hiddenLockPath);
  const rootPackages = rootLock?.packages;
  const nmPackages = nmLock?.packages;
  if (!rootPackages || typeof rootPackages !== 'object' || !nmPackages || typeof nmPackages !== 'object') {
    return false;
  }

  for (const [pkgPath, entry] of Object.entries(rootPackages)) {
    if (pkgPath === '') continue;
    const installed = nmPackages[pkgPath];
    if (!installed) {
      if (!entry?.optional) return false;
      continue;
    }
    if (
      installed.version !== entry?.version
      || installed.integrity !== entry?.integrity
      || installed.resolved !== entry?.resolved
    ) {
      return false;
    }
  }

  for (const pkgPath of Object.keys(nmPackages)) {
    if (!Object.hasOwn(rootPackages, pkgPath)) {
      return false;
    }
  }

  writeStamp(nodeModulesDir, expectedLockSha256, runtime);
  return true;
}

export function resolveMainRoot(cwd) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || !result.stdout) return null;
  try {
    const commonDir = fs.realpathSync(result.stdout.trim());
    if (path.basename(commonDir) === '.git') {
      return path.dirname(commonDir);
    }
  } catch {
    return null;
  }
  return null;
}

function defaultRunNpmCi(cwd) {
  const result = spawnSync('npm', NPM_CI_ARGS, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`npm ci exited with status ${result.status ?? 'unknown'}`);
  }
}

function defaultCloneNodeModules(srcDir, destDir) {
  const result = spawnSync('cp', ['-Rc', srcDir, destDir], {
    stdio: 'inherit',
  });
  return !result.error && result.status === 0;
}

function defaultPostCloneSetup(cwd) {
  const fixNodePty = path.join(cwd, 'scripts', 'fix-node-pty.js');
  if (fs.existsSync(fixNodePty)) {
    spawnSync(process.execPath, [fixNodePty], { cwd, stdio: 'inherit' });
  }
  const huskyBin = path.join(cwd, 'node_modules', '.bin', 'husky');
  if (fs.existsSync(huskyBin)) {
    const res = spawnSync(huskyBin, [], { cwd, stdio: 'inherit' });
    if (res.error || res.status !== 0) {
      console.warn('[deps] husky 初始化未成功，可按需手动运行 npx husky');
    }
  }
}

export function syncWorktreeDeps(options) {
  const {
    mode,
    cwd = process.cwd(),
    platform = process.platform,
    nodeModulesAbi = process.versions.modules,
    arch = process.arch,
    resolveMain = resolveMainRoot,
    cloneNodeModules = defaultCloneNodeModules,
    runNpmCi = defaultRunNpmCi,
    postCloneSetup = defaultPostCloneSetup,
    log = console.log,
  } = options;

  const runtime = { platform, nodeModulesAbi, arch };
  const lockPath = path.join(cwd, 'package-lock.json');
  const cwdLockSha = computeLockSha256(lockPath);
  const nodeModulesDir = path.join(cwd, 'node_modules');

  if (mode === 'post-merge') {
    if (cwdLockSha && isNodeModulesFresh(cwd, cwdLockSha, runtime)) {
      log('[deps] package-lock.json 未变化，跳过 npm ci');
      return { strategy: 'skip' };
    }
    log('[deps] package-lock.json 已变化或缺少依赖，执行 npm ci');
    runNpmCi(cwd);
    const updatedSha = computeLockSha256(lockPath);
    if (updatedSha && fs.existsSync(nodeModulesDir)) {
      writeStamp(nodeModulesDir, updatedSha, runtime);
    }
    return { strategy: 'npm-ci' };
  }

  if (mode === 'post-create') {
    if (platform === 'darwin' && cwdLockSha) {
      const mainRoot = resolveMain(cwd);
      const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : cwd;
      const realMain = mainRoot && fs.existsSync(mainRoot) ? fs.realpathSync(mainRoot) : null;
      if (realMain && realMain !== realCwd) {
        const mainLockSha = computeLockSha256(path.join(realMain, 'package-lock.json'));
        if (mainLockSha === cwdLockSha && isNodeModulesFresh(realMain, cwdLockSha, runtime)) {
          fs.rmSync(nodeModulesDir, { recursive: true, force: true });
          const startedAt = Date.now();
          const cloned = cloneNodeModules(path.join(realMain, 'node_modules'), nodeModulesDir);
          if (cloned) {
            writeStamp(nodeModulesDir, cwdLockSha, runtime);
            postCloneSetup(cwd);
            const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
            log(`[deps] 已通过 APFS 写时复制克隆主仓库 node_modules（${elapsedSec}s，跳过 npm ci）`);
            return { strategy: 'apfs-clone' };
          }
          log('[deps] APFS 克隆失败，清理残留并回落 npm ci');
          fs.rmSync(nodeModulesDir, { recursive: true, force: true });
        }
      }
    }

    log('[deps] 执行 npm ci --include=dev（--no-audit --no-fund --prefer-offline）');
    runNpmCi(cwd);
    const updatedSha = computeLockSha256(lockPath);
    if (updatedSha && fs.existsSync(nodeModulesDir)) {
      writeStamp(nodeModulesDir, updatedSha, runtime);
    }
    return { strategy: 'npm-ci' };
  }

  throw new Error(`Unknown mode "${String(mode)}"; expected "post-create" or "post-merge".`);
}

const isDirectRun = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url),
);

if (isDirectRun) {
  const mode = process.argv[2];
  try {
    syncWorktreeDeps({ mode });
  } catch (error) {
    console.error(`[deps] 同步依赖失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
