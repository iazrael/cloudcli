import fs from 'node:fs';
import path from 'node:path';
const REPLACED_DIRECTORIES = ['node_modules', 'dist-server', 'dist'];
export function createGitCheckoutStrategy({
  root, options, appName, step, log, cleanupCallbacks, markEnvironmentModified, throwIfSignaled,
  execCommand, captureCommand, runShell, stopServer, pm2RestartCommand, findRestartProblem,
  readInstalledCommit, formatError, verifyTimeout,
}) {
  const progress = {
    mergeStarted: false,
    merged: false,
    depsChanged: false,
    stopped: false,
    restarted: false,
    replaced: [],
  };
  let fromCommit = null;

  const owned = new Set();
  cleanupCallbacks.push(() => {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  });
  function claimBuild(name) {
    const dir = path.join(root, name);
    if (fs.existsSync(dir)) throw new Error(`Another build left ${name} in the checkout`);
    owned.add(dir);
  }
  return {
    canRollBack: () => progress.mergeStarted || progress.stopped || progress.replaced.length > 0,

    async prepareAndCutOver() {
      await clearLeftoverVersion();
      fromCommit = await captureCommand('git', ['rev-parse', 'HEAD']);

      if (options.mode === 'pull') {
        step('fetch');
        await execCommand('git', ['fetch', '--quiet']);
        if (options.target && await captureCommand('git', ['rev-parse', '@{u}']) !== options.target) {
          throw new Error('Upstream changed. Refresh and confirm the new target.');
        }
        markEnvironmentModified();
        progress.mergeStarted = true;
        step('merge');
        await execCommand('git', ['merge', '--ff-only', options.target || '@{u}']);
        progress.merged = (await captureCommand('git', ['rev-parse', 'HEAD'])) !== fromCommit;
        progress.depsChanged = progress.merged
          && (await captureCommand('git', ['diff', '--name-only', fromCommit, 'HEAD', '--', 'package.json', 'package-lock.json'])) !== '';
      }

      if (progress.depsChanged) {
        markEnvironmentModified();
        // Taken while the server still runs, so it does not add to the downtime.
        step('backup-dependencies');
        await linkTree(path.join(root, 'node_modules'), path.join(root, 'node_modules.old'));
        // Windows keeps a running server's native modules locked, so dependencies
        // are reinstalled with the server stopped. Dev dependencies are forced in
        // because vite and tsc are required even when PM2 sets NODE_ENV=production.
        step('stop');
        progress.stopped = true;
        await stopServer(root);
        step('install');
        progress.replaced.push('node_modules');
        await runShell('npm install --include=dev');
      }

      step('build-client');
      claimBuild('dist.next');
      await runShell('npm run build:client -- --outDir dist.next --emptyOutDir');

      // `postbuild:server` promotes `dist-server.next` over live `dist-server`
      // while preserving `dist-server.old`, so live files change from here on.
      markEnvironmentModified();
      claimBuild('dist-server.next');
      step('build-server');
      try {
        // Read by scripts/promote-dist-server.mjs. Scoped to this command only.
        await runShell('npm run build:server', { env: { CLOUDCLI_KEEP_PREVIOUS_BUILD: '1' } });
        progress.replaced.push('dist-server');
      } catch (error) {
        if (fs.existsSync(path.join(root, 'dist-server.old')) && !progress.replaced.includes('dist-server')) {
          progress.replaced.push('dist-server');
        }
        throw error;
      }

      throwIfSignaled('promote-client');
      step('promote-client');
      promoteClientBuild();
      progress.replaced.push('dist');

      const targetCommit = await captureCommand('git', ['rev-parse', 'HEAD']);
      if (options.target && options.target !== targetCommit) throw new Error('Checkout changed during build');
      return { targetCommit, targetAppRoot: root };
    },

    async restart() {
      progress.restarted = true;
      progress.stopped = false;
      await runShell(pm2RestartCommand(root));
    },

    async rollBack() {
      const problems = [];
      const restore = async (label, action) => {
        try {
          await action();
        } catch (error) {
          const message = `${label}: ${formatError(error)}`;
          log(`rollback step failed: ${message}`);
          problems.push(message);
        }
      };

      if (progress.restarted) {
        try {
          await stopServer(root);
        } catch (error) {
          const message = formatError(error);
          log(`rollback abandoned: ${message}`);
          return `${message} Nothing was put back; the previous version is kept in the ".old" directories.`;
        }
        progress.stopped = true;
      }

      if (
        !progress.replaced.includes('node_modules')
        && fs.existsSync(path.join(root, 'node_modules.old'))
        && fs.existsSync(path.join(root, 'node_modules'))
      ) {
        await restore('remove unused node_modules.old', () => (
          fs.promises.rm(path.join(root, 'node_modules.old'), { recursive: true, force: true, maxRetries: 3 })
        ));
      }
      if (progress.merged || progress.mergeStarted) {
        await restore('reset the checkout', async () => {
          if (progress.depsChanged) {
            await execCommand('git', ['checkout', 'HEAD', '--', 'package.json', 'package-lock.json']);
          }
          await execCommand('git', ['reset', '--keep', fromCommit]);
        });
      }
      for (const name of progress.replaced) {
        await restore(`restore ${name}`, async () => {
          try {
            swapInPrevious(name);
          } catch (error) {
            log(`cannot move ${name}.old back, rebuilding it: ${formatError(error)}`);
            const rebuild = {
              node_modules: 'npm install --include=dev',
              'dist-server': 'npm run build:server',
              dist: 'npm run build:client',
            };
            await runShell(rebuild[name]);
          }
        });
      }
      if (progress.stopped) {
        await restore(`restart ${appName}`, async () => {
          await runShell(pm2RestartCommand(root));
          const problem = await findRestartProblem(null, root);
          if (problem) throw new Error(problem);
        });
      }
      return problems.length > 0 ? problems.join(' ') : null;
    },

    async cleanup() {
      await removePreviousVersion();
    },
  };

  function swapInPrevious(name) {
    const live = path.join(root, name);
    const old = path.join(root, `${name}.old`);
    const failed = path.join(root, `${name}.next`);
    if (!fs.existsSync(old)) throw new Error(`${name}.old is missing`);
    fs.rmSync(failed, { recursive: true, force: true });
    if (fs.existsSync(live)) renameWithRetry(live, failed);
    try {
      renameWithRetry(old, live);
    } catch (error) {
      if (!fs.existsSync(live) && fs.existsSync(failed)) renameWithRetry(failed, live);
      throw error;
    }
    fs.rmSync(failed, { recursive: true, force: true });
  }

  async function clearLeftoverVersion() {
    const leftovers = REPLACED_DIRECTORIES.map((name) => `${name}.old`).filter((name) => fs.existsSync(path.join(root, name)));
    if (leftovers.length === 0) return;
    const installedCommit = readInstalledCommit(root);
    if (!installedCommit || await findRestartProblem(installedCommit, root, Math.min(verifyTimeout, 30000))) {
      throw new Error(`An earlier update left the previous version in ${leftovers.join(', ')}, and the installed one is not confirmed to work. `
        + 'Put these directories back, or delete them if they are not needed, before updating again.');
    }
    await removePreviousVersion();
  }

  async function removePreviousVersion() {
    for (const name of REPLACED_DIRECTORIES) {
      if (fs.existsSync(path.join(root, name))) {
        await fs.promises.rm(path.join(root, `${name}.old`), { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }

  async function linkTree(from, to) {
    throwIfSignaled('backup-dependencies');
    if (!fs.existsSync(from)) return;
    await fs.promises.mkdir(to);
    const entries = await fs.promises.readdir(from, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => !entry.isDirectory()).map(async (entry) => {
      throwIfSignaled('backup-dependencies');
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isSymbolicLink()) {
        await fs.promises.symlink(await fs.promises.readlink(source), target);
        return;
      }
      try {
        await fs.promises.link(source, target);
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : null;
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EACCES' && code !== 'EMLINK') {
          throw error;
        }
        await fs.promises.copyFile(source, target);
      }
    }));
    for (const entry of entries) {
      if (entry.isDirectory()) await linkTree(path.join(from, entry.name), path.join(to, entry.name));
    }
  }

  function promoteClientBuild() {
    const next = path.join(root, 'dist.next');
    const live = path.join(root, 'dist');
    const old = path.join(root, 'dist.old');
    if (!fs.existsSync(path.join(next, 'index.html'))) {
      throw new Error('dist.next/index.html is missing after the client build');
    }
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(live)) {
      renameWithRetry(live, old);
    }
    try {
      renameWithRetry(next, live);
    } catch (error) {
      if (fs.existsSync(old) && !fs.existsSync(live)) {
        renameWithRetry(old, live);
      }
      throw error;
    }
  }

  function renameWithRetry(from, to) {
    for (let attemptIndex = 0; ; attemptIndex += 1) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : null;
        if (attemptIndex >= 10 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
    }
  }

}
