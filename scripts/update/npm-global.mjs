import fs from 'node:fs';
import path from 'node:path';

import { parseUpdateManifest, stableVersion } from '../../shared/updatePackage.js';

const PACKAGE = '@azrael/cloudcli';
const CLI = 'dist-server/server/modules/cli/cli.js';

// Global updates move just the package. Its dependencies must travel with it.
// Fixed runtime updates instead promote the entire isolated prefix.
export async function stageRelease(prefix, version, { execCommand, readInstalledCommit }) {
  if (!stableVersion(version)) throw new Error('Expected a stable npm release');
  fs.mkdirSync(prefix, { recursive: true });
  fs.writeFileSync(path.join(prefix, 'package.json'), '{"private":true}', { flag: 'wx' });
  await execCommand('npm', [
    'install', '--prefix', prefix, '--omit=dev', '--install-strategy=nested',
    '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org',
    '--@azrael:registry=https://registry.npmjs.org', `${PACKAGE}@${version}`,
  ], { cwd: prefix });
  const dir = path.join(prefix, 'node_modules', PACKAGE);
  const manifest = parseUpdateManifest(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (manifest.name !== PACKAGE || manifest.version !== version || manifest.bin?.cloudcli !== CLI) {
    throw new Error('Staged package identity, version or executable does not match');
  }
  for (const file of [CLI, 'dist-server/server/index.js', 'dist/index.html', 'scripts/self-update.mjs']) {
    fs.accessSync(path.join(dir, file), file === CLI ? fs.constants.X_OK : fs.constants.R_OK);
  }
  const commit = readInstalledCommit(dir);
  if (!commit) throw new Error('Missing npm build commit');
  // Exercise the actual native bindings before the running package is touched.
  await execCommand(process.execPath, ['-e', `
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    require('node-pty');
  `], { cwd: dir });
  return { dir, commit };
}

// Keep local configuration outside the npm payload. Never overwrite a staged file.
export function preserveEnvironment(root, dir) {
  const file = path.join(root, '.env');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Cannot migrate a non-regular .env automatically');
  fs.linkSync(file, path.join(dir, '.env'));
}

function restartViaCli() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('CLI restart timed out')), 45000);
    function finish(error) {
      clearTimeout(timer);
      process.off('message', reply);
      if (error) reject(error);
      else resolve();
    }
    const reply = (message) => finish(message === 'started' ? null : new Error('CLI restart failed'));
    process.once('message', reply);
    process.send('restart', (error) => { if (error) finish(error); });
  });
}

export function createNpmGlobalStrategy(context) {
  const { root, options, step, cleanupCallbacks, protectCutover, findRestartProblem,
    pm2RestartCommand, runShell, readInstalledCommit } = context;
  const previous = root + '.previous';
  let switched = false;
  let prefix;
  let oldCommit;
  let oldVersion;
  const restart = () => options.supervised ? restartViaCli() : runShell(pm2RestartCommand(root));
  return {
    canRollBack: () => switched,
    async prepareAndCutOver() {
      const manifest = parseUpdateManifest(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (manifest.name !== PACKAGE || fs.lstatSync(root).isSymbolicLink() || fs.existsSync(previous)) {
        throw new Error('Unexpected npm installation or unresolved previous update');
      }
      oldVersion = manifest.version;
      oldCommit = readInstalledCommit(root);
      prefix = fs.mkdtempSync(path.join(path.dirname(root), '.cloudcli-stage-'));
      cleanupCallbacks.push(() => fs.rmSync(prefix, { recursive: true, force: true }));
      step('stage-install');
      const { dir, commit } = await stageRelease(prefix, options.version, context);
      preserveEnvironment(root, dir);
      step('cutover');
      protectCutover();
      fs.renameSync(root, previous);
      try {
        fs.renameSync(dir, root);
        switched = true;
      } catch (error) {
        fs.renameSync(previous, root);
        throw error;
      }
      return { targetCommit: commit, targetAppRoot: root };
    },
    restart,
    async rollBack() {
      const failed = path.join(prefix, 'failed');
      fs.renameSync(root, failed);
      try {
        fs.renameSync(previous, root);
      } catch (error) {
        fs.renameSync(failed, root);
        throw error;
      }
      await restart();
      return findRestartProblem(oldCommit, root, undefined, oldVersion);
    },
    cleanup() {
      fs.rmSync(previous, { recursive: true, force: true });
    },
  };
}
