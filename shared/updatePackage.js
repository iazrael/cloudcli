import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The CLI, server and detached runner must lock the same home. */
export function runtimeHome(override = process.env.CLOUDCLI_RUNTIME_HOME) {
  return path.resolve(override || path.join(os.homedir(), '.cloudcli'));
}

/** Parse source metadata once with identical rules in all three entrypoints. */
export function parseUpdateManifest(raw) {
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected a JSON object');
  if (data.name !== undefined) {
    if (typeof data.name !== 'string' || !data.name.trim()) throw new Error('"name" must be a non-empty string');
    data.name = data.name.trim();
    if (!/^(?:@[\w-]+\/)?[\w-][\w.-]*$/.test(data.name)) throw new Error('invalid package name');
  }
  return data;
}

/** Only official, stable numeric releases are eligible for automated installation. */
export function stableVersion(value) {
  return typeof value === 'string' && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value);
}

/** Reject project dependencies, npx caches, links and read-only package prefixes. */
export function isGlobalNpmInstall(root) {
  if (process.platform === 'win32' || !root.endsWith('/lib/node_modules/@azrael/cloudcli')) return false;
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (root !== path.join(fs.realpathSync(globalRoot), '@azrael/cloudcli') || fs.lstatSync(root).isSymbolicLink()) return false;
    fs.accessSync(path.dirname(root), fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (error) {
    console.warn('[SystemUpdate] Global npm install unavailable:', error.code ?? error.name);
    return false;
  }
}

/** Resolve aliases even when the configured database has not been created yet. */
function resolveDataPath(value) {
  let current = value;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error('Cannot resolve update data path');
    current = parent;
  }
  return path.resolve(fs.realpathSync(current), path.relative(current, value));
}

/** Return the conflicting setting, never its value. PM2 resolves relative paths from app.cwd. */
export function conflictingDataSetting(directories, env, cwd) {
  for (const key of ['DATABASE_PATH', 'CLOUDCLI_DATA_DIR']) {
    const value = env[key]?.trim();
    if (!value || (key === 'DATABASE_PATH' && value === ':memory:')) continue;
    const candidate = path.resolve(cwd, value);
    for (const dir of directories) {
      // A symlink inside the replaced directory disappears even if its target survives.
      if (candidate === dir || candidate.startsWith(dir + path.sep)) return key;
      const relative = path.relative(resolveDataPath(dir), resolveDataPath(candidate));
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return key;
    }
  }
  return null;
}
