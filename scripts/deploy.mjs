#!/usr/bin/env node
// CLI 部署薄入口：复用统一升级执行器 `scripts/self-update.mjs` 的 `fixed-runtime` 策略，
// 完成编译 → 打包 → 独立暂存目录安装 → 原子切换 `~/.cloudcli/runtime` → PM2 重启 →
// `/health` 连续三次目标 commit 校验 → 失败自动回滚 `runtime-previous`。
//
// 用法：pnpm run deploy [--bump]
// 默认沿用 package.json 当前版本号；`--bump` 才自增 patch 版本并单独提交。
// 前台仅预检互斥锁、拉起单层 detached 执行器并 `tail -f` 跟读 `~/.cloudcli/deploy.log`，
// 关闭终端、按 Ctrl-C 或宿主服务重启均不会中断后台部署，也不会与 Web 升级产生嵌套进程。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  claimProcessLock,
  getHeldLockOwner,
  releaseProcessLock,
  resolveUpdateDirectory,
} from '../shared/processLock.js';

const APP_NAME = 'cloudcli';
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const RUNNER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'self-update.mjs');
const CLOUDCLI_HOME = path.resolve(
  process.env.CLOUDCLI_RUNTIME_HOME || path.join(os.homedir(), '.cloudcli'),
);
const DEPLOY_LOCK = path.join(CLOUDCLI_HOME, 'deploy.lock');
const DEPLOY_LOG = path.join(CLOUDCLI_HOME, 'deploy.log');
const args = process.argv.slice(2);
const shouldBump = args.includes('--bump');

function fail(message) {
  console.error(`\n[deploy] ✗ ${message}`);
  process.exit(1);
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function readRequiredPackageName(pkgJsonPath) {
  if (!fs.existsSync(pkgJsonPath)) {
    fail(`未找到 package.json：${pkgJsonPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch (error) {
    fail(`无法解析 package.json（${pkgJsonPath}）：${formatError(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail(`package.json 内容无效（期望 JSON 对象）：${pkgJsonPath}`);
  }
  if (parsed.name !== undefined && (typeof parsed.name !== 'string' || !parsed.name.trim())) {
    fail(`package.json 的 name 字段必须是非空字符串：${pkgJsonPath}`);
  }
  return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : APP_NAME;
}

function readExistingBuildCommit(buildInfoPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
    const commit = parsed?.commit;
    return typeof commit === 'string' && commit ? commit : null;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    console.warn(`[deploy] ! 读取既有构建元数据失败（${buildInfoPath}）：${formatError(error)}`);
    return null;
  }
}

function readHeadCommit(repoRoot) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim() || null;
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error && error.stderr
      ? String(error.stderr).trim()
      : '';
    console.warn(`[deploy] ! 无法读取当前仓库 Git HEAD（${repoRoot}）：${stderr || formatError(error)}`);
    return null;
  }
}

const pkgJsonPath = path.join(REPO_ROOT, 'package.json');
const pkgName = readRequiredPackageName(pkgJsonPath);
const expectedRuntimePath = path.join(CLOUDCLI_HOME, 'runtime', 'node_modules', ...pkgName.split('/'));
const updateDirectory = resolveUpdateDirectory(CLOUDCLI_HOME, expectedRuntimePath);
const statePath = path.join(updateDirectory, 'state.json');
const updateLogPath = path.join(updateDirectory, 'update.log');
const updateLockPath = path.join(updateDirectory, 'update.lock');

// 在截断任何日志或状态文件之前先核查互斥锁，避免并发触发冲掉正在运行部署的日志。
const activeDeployPid = getHeldLockOwner(DEPLOY_LOCK);
if (activeDeployPid !== null) {
  fail(
    activeDeployPid > 0
      ? `已有部署或升级正在运行（PID ${activeDeployPid}），请等待它完成`
      : `部署锁正在初始化中，请稍后再试：${DEPLOY_LOCK}`,
  );
}
if (!claimProcessLock(updateLockPath)) {
  const activeUpdatePid = getHeldLockOwner(updateLockPath);
  fail(
    activeUpdatePid && activeUpdatePid > 0
      ? `已有升级任务正在运行（PID ${activeUpdatePid}），请等待它完成`
      : `无法取得升级锁，可能已有任务正在运行：${updateLockPath}`,
  );
}

fs.mkdirSync(CLOUDCLI_HOME, { recursive: true });
fs.mkdirSync(updateDirectory, { recursive: true });

const startedAt = new Date();
const fromCommit = readExistingBuildCommit(path.join(expectedRuntimePath, 'dist', 'build-info.json')) || 'unknown';
const targetCommit = readHeadCommit(REPO_ROOT);
const initialJob = {
  id: `${startedAt.getTime()}`,
  mode: 'deploy',
  installStrategy: 'fixed-runtime',
  state: 'running',
  step: 'queued',
  startedAt: startedAt.toISOString(),
  finishedAt: null,
  fromCommit,
  targetCommit,
  error: null,
  pid: null,
};
fs.writeFileSync(statePath, JSON.stringify(initialJob, null, 2));

const banner = `[deploy] ${startedAt.toISOString()} 启动，参数：${args.join(' ') || '（无）'}\n`;
fs.writeFileSync(updateLogPath, banner);

// 让 `~/.cloudcli/deploy.log` 与实例 `update.log` 共享同一 inode，Web 状态轮询与终端
// `tail -f` 实时看到同一份输出；跨文件系统无法硬链时退化为直接写 `DEPLOY_LOG`。
let runnerLogPath = updateLogPath;
const tempDeployLog = `${DEPLOY_LOG}.${process.pid}.tmp`;
try {
  fs.rmSync(tempDeployLog, { force: true });
  fs.linkSync(updateLogPath, tempDeployLog);
  fs.renameSync(tempDeployLog, DEPLOY_LOG);
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  console.warn(`[deploy] ! 无法硬链部署日志（${code || formatError(error)}），回退为直接写入 ${DEPLOY_LOG}`);
  fs.rmSync(tempDeployLog, { force: true });
  fs.writeFileSync(DEPLOY_LOG, banner);
  runnerLogPath = DEPLOY_LOG;
}

const runnerArgs = [
  RUNNER_SCRIPT,
  'run',
  '--root', expectedRuntimePath,
  '--strategy', 'fixed-runtime',
  '--mode', 'deploy',
  '--repo', REPO_ROOT,
  '--app', APP_NAME,
  '--state', statePath,
  '--log', runnerLogPath,
  '--deploy-lock', DEPLOY_LOCK,
  '--runtime-home', CLOUDCLI_HOME,
  '--exit-on-failure',
  ...(shouldBump ? ['--bump'] : []),
];

let worker;
try {
  worker = spawn(process.execPath, runnerArgs, {
    cwd: os.tmpdir(),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  worker.unref();
} catch (error) {
  releaseProcessLock(updateLockPath);
  fail(`无法启动升级执行器：${error instanceof Error ? error.message : String(error)}`);
}

console.log(`[deploy] 部署已在后台启动（PID ${worker.pid}），日志：${DEPLOY_LOG}`);
console.log('[deploy] 以下为实时日志。在这里按 Ctrl-C 只停止跟读，不会中断后台部署。');

const tail = process.platform === 'win32'
  ? null
  : spawn('tail', ['-n', '+1', '-f', DEPLOY_LOG], { stdio: ['ignore', 'inherit', 'inherit'] });

function stopTailingAndExit(code) {
  if (tail && !tail.killed) {
    tail.kill('SIGTERM');
  }
  process.exit(code);
}

process.on('SIGINT', () => stopTailingAndExit(130));
process.on('SIGTERM', () => stopTailingAndExit(143));

const exitCode = await new Promise((resolve) => {
  worker.on('exit', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  worker.on('error', () => resolve(1));
});

await new Promise((resolve) => setTimeout(resolve, 350));
if (tail && !tail.killed) {
  tail.kill('SIGTERM');
}

if (exitCode === 0) {
  console.log('\n[deploy] ✓ 部署并健康校验完成');
} else {
  console.error(`\n[deploy] ✗ 部署失败（退出码 ${exitCode}），详情见 ${DEPLOY_LOG}`);
}
process.exit(exitCode);
