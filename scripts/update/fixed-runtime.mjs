import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import os from 'node:os';
import { preserveEnvironment, stageRelease } from './npm-global.mjs';
import { isProcessAlive } from '../../shared/processLock.js';
import { conflictingDataSetting, parseUpdateManifest } from '../../shared/updatePackage.js';
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org';
const PROXY_ENV_KEYS = [
  'http_proxy', 'https_proxy', 'all_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'npm_config_proxy', 'npm_config_https_proxy',
];

function comparablePath(value) {
  return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
}

export function createFixedRuntimeStrategy({
  options, root, cloudcliHome, appName, cleanupCallbacks, childEnvironment, log, formatError,
  execCommand, captureCommand, runShell, attempt, step, readInstalledCommit, throwIfSignaled, protectCutover,
  findRestartProblem,
}) {
  const repoRoot = options.repo ? path.resolve(options.repo) : cloudcliHome;
  const shouldBump = Boolean(options.bump);
  const runtimeDir = path.join(cloudcliHome, 'runtime');
  const nextRuntimeDir = path.join(cloudcliHome, `runtime-next-${process.pid}`);
  const previousRuntimeDir = path.join(cloudcliHome, 'runtime-previous');
  const deployDir = path.join(cloudcliHome, 'deploy');

  const progress = {
    cutOver: false,
    previousCommit: null,
    previousVersion: null,
    pkgName: appName,
    expectedRuntimePath: root,
    expectedServerEntry: '',
    ecosystemPath: '',
  };

  function assertFixedEcosystem() {
    const pm2Home = childEnvironment.PM2_HOME || path.join(os.homedir(), '.pm2');
    const ecosystemPath = path.join(pm2Home, 'ecosystem.config.cjs');
    if (!fs.existsSync(ecosystemPath)) {
      throw new Error(`PM2 ecosystem config does not exist: ${ecosystemPath}`);
    }
    let configuredApp;
    try {
      const requireFromRunner = createRequire(import.meta.url);
      delete requireFromRunner.cache[requireFromRunner.resolve(ecosystemPath)];
      const ecosystemConfig = requireFromRunner(ecosystemPath);
      configuredApp = ecosystemConfig?.apps?.find((entry) => entry?.name === appName);
    } catch (error) {
      throw new Error(`Cannot read PM2 ecosystem config (${ecosystemPath}): ${error instanceof Error ? error.message : String(error)}`);
    }
    if (
      !configuredApp?.script
      || !configuredApp?.cwd
      || comparablePath(configuredApp.script) !== comparablePath(progress.expectedServerEntry)
      || comparablePath(configuredApp.cwd) !== comparablePath(progress.expectedRuntimePath)
    ) {
      throw new Error(`PM2 app "${appName}" in ${ecosystemPath} must point at fixed runtime ${progress.expectedRuntimePath}`);
    }
    // CLI deploys don't inherit the live server's .env. Match server/load-env.ts
    // for these two settings without importing any other package configuration.
    const dataEnv = {};
    const envPath = path.join(progress.expectedRuntimePath, '.env');
    if (fs.existsSync(envPath)) {
      for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
        const match = /^(DATABASE_PATH|CLOUDCLI_DATA_DIR)=(.*)$/.exec(line.trim());
        if (match) dataEnv[match[1]] ||= match[2].trim();
      }
    }
    const replaced = [runtimeDir, previousRuntimeDir, nextRuntimeDir];
    if (fs.existsSync(cloudcliHome)) {
      for (const entry of fs.readdirSync(cloudcliHome)) {
        if (/^runtime-next-\d+$/.test(entry)) replaced.push(path.join(cloudcliHome, entry));
      }
    }
    for (const env of [childEnvironment, configuredApp.env, configuredApp.env_production, dataEnv]) {
      if (!env) continue;
      const conflict = conflictingDataSetting(replaced, env, configuredApp.cwd);
      if (conflict) throw new Error(`${conflict} must be outside the runtime directories before deployment.`);
    }
    progress.ecosystemPath = ecosystemPath;
  }

  async function getRegisteredPm2App() {
    const raw = await captureCommand('pm2', ['jlist']);
    const matches = JSON.parse(raw).filter((entry) => entry?.name === appName);
    if (matches.length > 1) {
      throw new Error(`PM2 has ${matches.length} "${appName}" entries; refusing automatic cutover.`);
    }
    return matches[0] ?? null;
  }

  async function startOrRestartFixedRuntime() {
    const registered = await getRegisteredPm2App();
    if (!registered) {
      await runShell(`pm2 start "${progress.ecosystemPath}" --only ${appName}`);
    } else {
      const execPath = registered.pm2_env?.pm_exec_path;
      const pmCwd = registered.pm2_env?.pm_cwd;
      const alreadyFixed = execPath && pmCwd
        && comparablePath(execPath) === comparablePath(progress.expectedServerEntry)
        && comparablePath(pmCwd) === comparablePath(progress.expectedRuntimePath);
      if (alreadyFixed) {
        await runShell(`pm2 restart "${progress.ecosystemPath}" --only ${appName} --update-env`);
      } else {
        log(`PM2 entry still points at ${execPath ?? 'unknown'}; recreating fixed runtime process entry`);
        await runShell(`pm2 delete ${String(registered.pm_id)}`);
        await runShell(`pm2 start "${progress.ecosystemPath}" --only ${appName}`);
      }
    }

    const verified = await getRegisteredPm2App();
    if (
      !verified?.pm2_env?.pm_exec_path
      || !verified?.pm2_env?.pm_cwd
      || comparablePath(verified.pm2_env.pm_exec_path) !== comparablePath(progress.expectedServerEntry)
      || comparablePath(verified.pm2_env.pm_cwd) !== comparablePath(progress.expectedRuntimePath)
    ) {
      throw new Error(`PM2 app "${appName}" is still not running from ${progress.expectedRuntimePath}`);
    }
  }

  function restorePreviousRuntime() {
    if (!fs.existsSync(previousRuntimeDir)) return false;
    fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
    if (fs.existsSync(runtimeDir)) fs.renameSync(runtimeDir, nextRuntimeDir);
    try {
      fs.renameSync(previousRuntimeDir, runtimeDir);
    } catch (error) {
      if (!fs.existsSync(runtimeDir) && fs.existsSync(nextRuntimeDir)) {
        fs.renameSync(nextRuntimeDir, runtimeDir);
      }
      throw error;
    }
    fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
    return true;
  }

  async function ensureNativeDependencies(stagedPkgDir) {
    const requireFromRunner = createRequire(import.meta.url);
    const realStagedDir = fs.realpathSync(stagedPkgDir);
    let sqliteProbe;
    try {
      const sqliteManifest = requireFromRunner.resolve('better-sqlite3/package.json', { paths: [realStagedDir] });
      sqliteProbe = fs.realpathSync(path.dirname(sqliteManifest));
    } catch (error) {
      throw new Error(`Cannot resolve better-sqlite3 in staged runtime (${stagedPkgDir}): ${formatError(error)}`);
    }
    const sqliteBinary = path.join(sqliteProbe, 'build', 'Release', 'better_sqlite3.node');
    if (!fs.existsSync(sqliteBinary)) {
      log('better-sqlite3 native binary missing after pnpm install; running fallback npm install script');
      await runShell('npm run install', { cwd: sqliteProbe });
      if (!fs.existsSync(sqliteBinary)) {
        throw new Error(`better-sqlite3 native binary is still missing: ${sqliteBinary}`);
      }
    }

    let ptyProbe = null;
    try {
      const ptyManifest = requireFromRunner.resolve('node-pty/package.json', { paths: [realStagedDir] });
      ptyProbe = fs.realpathSync(path.dirname(ptyManifest));
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null;
      if (code !== 'MODULE_NOT_FOUND') {
        throw new Error(`Cannot inspect node-pty in staged runtime (${stagedPkgDir}): ${formatError(error)}`);
      }
      log('node-pty is not present in staged runtime; skipping spawn-helper permission check');
    }
    if (ptyProbe) {
      const prebuilds = path.join(ptyProbe, 'prebuilds');
      let fixedCount = 0;
      if (fs.existsSync(prebuilds)) {
        for (const entry of fs.readdirSync(prebuilds)) {
          const helper = path.join(prebuilds, entry, 'spawn-helper');
          if (fs.existsSync(helper) && (fs.statSync(helper).mode & 0o111) === 0) {
            fs.chmodSync(helper, 0o755);
            fixedCount += 1;
          }
        }
      }
      if (fixedCount > 0) log(`restored execute permission on ${fixedCount} node-pty spawn-helper binary(s)`);
    }
  }

  async function updateGlobalCliLink() {
    let globalBinDir = null;
    try {
      globalBinDir = await captureCommand('pnpm', ['bin', '-g'], { cwd: repoRoot });
    } catch (error) {
      log(`pnpm global bin directory unavailable (${formatError(error)}); skipping global CLI symlink update`);
      return;
    }
    if (!globalBinDir) {
      log('pnpm global bin directory returned empty path; skipping global CLI symlink update');
      return;
    }
    fs.mkdirSync(globalBinDir, { recursive: true });
    const cliEntry = path.join(progress.expectedRuntimePath, 'dist-server', 'server', 'modules', 'cli', 'cli.js');
    const cliLink = path.join(globalBinDir, appName);
    const nextCliLink = path.join(globalBinDir, `.${appName}-next-${process.pid}`);
    try {
      fs.rmSync(nextCliLink, { force: true });
      fs.symlinkSync(cliEntry, nextCliLink);

      let globalRoot = null;
      try {
        globalRoot = await captureCommand('pnpm', ['root', '-g'], { cwd: repoRoot });
      } catch (error) {
        log(`pnpm global root unavailable (${formatError(error)}); skipping legacy global package check`);
      }
      const globalManifest = globalRoot ? path.join(path.dirname(globalRoot), 'package.json') : null;
      if (globalManifest && fs.existsSync(globalManifest)) {
        const manifest = JSON.parse(fs.readFileSync(globalManifest, 'utf8'));
        for (const legacyPkg of new Set([appName, progress.pkgName])) {
          if (manifest.dependencies?.[legacyPkg]) {
            await attempt(`remove legacy global ${legacyPkg}`, () => (
              runShell(`pnpm remove -g "${legacyPkg}"`, { cwd: repoRoot })
            ));
          }
        }
      }

      fs.renameSync(nextCliLink, cliLink);
      log(`global CLI link updated: ${cliLink} -> ${cliEntry}`);
    } catch (error) {
      fs.rmSync(nextCliLink, { force: true });
      throw error;
    }
  }

  function pruneDeployTarballs(keepCount = 2) {
    if (!fs.existsSync(deployDir)) return;
    const tarballs = fs.readdirSync(deployDir)
      .filter((file) => file.endsWith('.tgz'))
      .map((file) => ({ name: file, mtimeMs: fs.statSync(path.join(deployDir, file)).mtimeMs }))
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const old of tarballs.slice(keepCount)) {
      fs.rmSync(path.join(deployDir, old.name), { force: true });
    }
    if (tarballs.length > keepCount) {
      log(`pruned ${tarballs.length - keepCount} old deploy tarball(s)`);
    }
  }

  return {
    canRollBack: () => progress.cutOver,

    async prepareAndCutOver() {
      const pkgJsonPath = path.join(repoRoot, 'package.json');
      const registry = options.mode === 'npm';
      if (!registry && !fs.existsSync(pkgJsonPath)) throw new Error(`package.json is missing in ${repoRoot}`);
      const pkgData = registry ? { name: '@azrael/cloudcli' } : parseUpdateManifest(fs.readFileSync(pkgJsonPath, 'utf8'));
      progress.pkgName = pkgData.name || appName;
      const pkgSegments = progress.pkgName.split('/');
      progress.expectedRuntimePath = path.join(runtimeDir, 'node_modules', ...pkgSegments);
      progress.expectedServerEntry = path.join(progress.expectedRuntimePath, 'dist-server', 'server', 'index.js');

      // Validate PM2 ecosystem contract up front before running an expensive build.
      assertFixedEcosystem();

      // Register cleanup only after checking that staging is safe to remove.
      cleanupCallbacks.push(() => {
        fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
      });

      // Mirror fixed-runtime logs to `<cloudcliHome>/deploy.log` via hard link
      // once `deploy.lock` is held, so SSH operators watching `~/.cloudcli/deploy.log`
      // see Web-triggered deploys too without disturbing any active run.
      const deployLogPath = path.join(cloudcliHome, 'deploy.log');
      if (!sameInode(options.log, deployLogPath)) {
        const tempLink = `${deployLogPath}.${process.pid}.tmp`;
        try {
          fs.rmSync(tempLink, { force: true });
          fs.linkSync(options.log, tempLink);
          fs.renameSync(tempLink, deployLogPath);
        } catch (error) {
          fs.rmSync(tempLink, { force: true });
          log(`could not mirror update log to ${deployLogPath}: ${formatError(error)}`);
        }
      }

      fs.mkdirSync(cloudcliHome, { recursive: true });
      for (const entry of fs.readdirSync(cloudcliHome, { withFileTypes: true })) {
        const orphanPid = /^runtime-next-(\d+)$/.exec(entry.name)?.[1];
        if (entry.isDirectory() && orphanPid && !isProcessAlive(Number(orphanPid))) {
          fs.rmSync(path.join(cloudcliHome, entry.name), { recursive: true, force: true });
          log(`removed stale staging directory ${entry.name}`);
        }
      }

      progress.previousCommit = readInstalledCommit(progress.expectedRuntimePath);

      let targetCommit;
      if (registry) {
        if (root !== progress.expectedRuntimePath) throw new Error('Unexpected runtime path');
        step('stage-install');
        const release = await stageRelease(nextRuntimeDir, options.version, { execCommand, readInstalledCommit });
        progress.previousVersion = parseUpdateManifest(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
        preserveEnvironment(root, release.dir);
        targetCommit = release.commit;
      } else {
        targetCommit = await stageCheckout(pkgData, pkgJsonPath, pkgSegments);
      }

      throwIfSignaled('cutover');
      step('cutover');
      assertFixedEcosystem();
      protectCutover();
      try {
        fs.rmSync(previousRuntimeDir, { recursive: true, force: true });
        if (fs.existsSync(runtimeDir)) fs.renameSync(runtimeDir, previousRuntimeDir);
        fs.renameSync(nextRuntimeDir, runtimeDir);
        progress.cutOver = true;
      } catch (error) {
        if (!fs.existsSync(runtimeDir) && fs.existsSync(previousRuntimeDir)) {
          fs.renameSync(previousRuntimeDir, runtimeDir);
        }
        throw new Error(`Failed to cut over fixed runtime: ${error instanceof Error ? error.message : String(error)}`);
      }
      log(`cut over fixed runtime to ${progress.expectedRuntimePath}`);
      return { targetCommit, targetAppRoot: progress.expectedRuntimePath };
    },

    async restart() {
      await startOrRestartFixedRuntime();
    },

    async rollBack() {
      try {
        if (!restorePreviousRuntime()) {
          return 'no previous runtime exists in runtime-previous to restore.';
        }
        await startOrRestartFixedRuntime();
        const problem = await findRestartProblem(progress.previousCommit, progress.expectedRuntimePath, undefined, progress.previousVersion);
        if (problem) throw new Error(problem);
        await attempt('save rolled-back pm2 process list', () => runShell('pm2 save'));
        return null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`fixed-runtime rollback failed: ${message}`);
        return message;
      }
    },

    async cleanup() {
      if (options.mode === 'npm') return;
      await updateGlobalCliLink();
      pruneDeployTarballs(2);
    },
  };

  async function stageCheckout(pkgData, pkgJsonPath, pkgSegments) {
    if (shouldBump) {
      const parts = String(pkgData.version || '1.0.0').split('.');
      if (parts.length >= 3) {
        parts[2] = String(Number.parseInt(parts[2], 10) + 1);
        pkgData.version = parts.join('.');
      } else {
        pkgData.version = `${pkgData.version || '1.0'}.1`;
      }
      fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkgData, null, 2)}\n`);
      log(`bumped version to v${pkgData.version}`);
      try {
        await captureCommand('git', [
          'commit', '--no-verify', '-m', `chore(release): v${pkgData.version}`, '--', pkgJsonPath,
        ], { cwd: repoRoot });
      } catch (error) {
        log(`warning: could not commit bumped package.json (${formatError(error)}); build fingerprint may carry -dirty`);
      }
    }

    step('build');
    await runShell('pnpm build', { cwd: repoRoot });
    const targetCommit = readInstalledCommit(repoRoot)
      || (await captureCommand('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }));

    if (options.target && options.target !== targetCommit) throw new Error('Source changed. Refresh and confirm the new commit.');
    step('pack');
    fs.mkdirSync(deployDir, { recursive: true });
    const packOutput = await captureCommand('pnpm', ['pack', '--pack-destination', deployDir], { cwd: repoRoot });
    const packLine = packOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
    if (!packLine) {
      throw new Error('pnpm pack did not output a tarball path');
    }
    const tarball = path.isAbsolute(packLine) ? packLine : path.join(deployDir, path.basename(packLine));
    if (!fs.existsSync(tarball)) {
      throw new Error(`packed tarball does not exist: ${tarball}`);
    }

    step('stage-install');
    const buildAllowlist = [progress.pkgName, 'better-sqlite3'];
    fs.rmSync(nextRuntimeDir, { recursive: true, force: true });
    fs.mkdirSync(nextRuntimeDir, { recursive: true });
    fs.writeFileSync(path.join(nextRuntimeDir, 'package.json'), `${JSON.stringify({
      private: true,
      dependencies: { [progress.pkgName]: `file:${tarball}` },
    }, null, 2)}\n`);
    fs.writeFileSync(
      path.join(nextRuntimeDir, 'pnpm-workspace.yaml'),
      `allowBuilds:\n${buildAllowlist.map((name) => `  ${JSON.stringify(name)}: true`).join('\n')}\nstrictDepBuilds: false\n`,
    );

    const directEnv = {};
    for (const key of PROXY_ENV_KEYS) directEnv[key] = undefined;
    const installAttempts = [
      { label: 'direct registry (proxy stripped)', env: directEnv },
      { label: `official registry (${OFFICIAL_NPM_REGISTRY})`, env: { npm_config_registry: OFFICIAL_NPM_REGISTRY } },
    ];
    let installed = false;
    let lastInstallError = null;
    for (const attemptSpec of installAttempts) {
      log(`staging install: ${attemptSpec.label}`);
      try {
        await runShell('pnpm install --prod --config.node-linker=hoisted', {
          cwd: nextRuntimeDir,
          env: attemptSpec.env,
        });
        installed = true;
        break;
      } catch (error) {
        lastInstallError = error;
        log(`staging install attempt "${attemptSpec.label}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!installed) {
      throw new Error(`staging install failed in ${nextRuntimeDir}: ${lastInstallError instanceof Error ? lastInstallError.message : 'all attempts failed'}`);
    }

    const stagedPkgDir = path.join(nextRuntimeDir, 'node_modules', ...pkgSegments);
    const stagedEntry = path.join(stagedPkgDir, 'dist-server', 'server', 'index.js');
    if (!fs.existsSync(stagedEntry)) {
      throw new Error(`staged runtime is missing server entrypoint: ${stagedEntry}`);
    }
    await ensureNativeDependencies(stagedPkgDir);

    return targetCommit;
  }

  function sameInode(firstPath, secondPath) {
    try {
      const first = fs.statSync(firstPath);
      const second = fs.statSync(secondPath);
      return first.dev === second.dev && first.ino === second.ino;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null;
      if (code !== 'ENOENT') {
        log(`sameInode check failed (${firstPath}, ${secondPath}): ${formatError(error)}`);
      }
      return false;
    }
  }

}
