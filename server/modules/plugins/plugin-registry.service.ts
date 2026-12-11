// @ts-nocheck -- the registry's dynamic manifest schema is narrowed by Plugins service adapters.
import fs from 'fs';
import path from 'path';
import os from 'os';

import { spawn } from 'cross-spawn';

import {
  createPluginGitError, createPluginGitSpawnError, getPluginGitSpawnOptions, stopPluginGitOnServerExit,
} from './plugin-git.service.js';

const PLUGINS_DIR = path.join(os.homedir(), '.cloudcli', 'plugins');
const PLUGINS_CONFIG_PATH = path.join(os.homedir(), '.cloudcli', 'plugins.json');
const LEGACY_PLUGINS_DIR = path.join(os.homedir(), '.claude-code-ui', 'plugins');
const LEGACY_PLUGINS_CONFIG_PATH = path.join(os.homedir(), '.claude-code-ui', 'plugins.json');

let legacyMigrationDone = false;

/**
 * One-time relocation of plugin data from the legacy ~/.claude-code-ui root into
 * ~/.cloudcli. Paths are injectable so plugin-registry tests can drive the
 * migration against a temp directory. Best-effort: failures only warn so a
 * broken legacy tree never blocks plugin scanning.
 */
export function migrateLegacyPluginPaths(options = {}) {
  if (legacyMigrationDone && !options.force) return;
  legacyMigrationDone = true;
  const fromDir = options.fromDir || LEGACY_PLUGINS_DIR;
  const fromConfig = options.fromConfig || LEGACY_PLUGINS_CONFIG_PATH;
  const toDir = options.toDir || PLUGINS_DIR;
  const toConfig = options.toConfig || PLUGINS_CONFIG_PATH;
  try {
    fs.mkdirSync(path.dirname(toConfig), { recursive: true });
    if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) {
      fs.renameSync(fromDir, toDir);
    }
    if (fs.existsSync(fromConfig) && !fs.existsSync(toConfig)) {
      fs.renameSync(fromConfig, toConfig);
    }
    // Remove the legacy root when we emptied it; keep it if anything else lives there.
    const legacyRoot = path.dirname(fromConfig);
    try { fs.rmdirSync(legacyRoot); } catch { /* not empty or missing */ }
  } catch (err) {
    console.warn('[Plugins] Legacy ~/.claude-code-ui migration failed:', err.message);
  }
}

export function getPluginsDir() {
  migrateLegacyPluginPaths();
  if (!fs.existsSync(PLUGINS_DIR)) {
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  }
  return PLUGINS_DIR;
}

const REQUIRED_MANIFEST_FIELDS = ['name', 'displayName', 'entry'];

/** Strip embedded credentials from a repo URL before exposing it to the client. */
function sanitizeRepoUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    // Not a parseable URL (e.g. SSH shorthand) — strip user:pass@ segment
    return raw.replace(/\/\/[^@/]+@/, '//');
  }
}
const ALLOWED_TYPES = ['react', 'module'];
const ALLOWED_SLOTS = ['tab', 'permission-card'];

export function getPluginsConfig() {
  migrateLegacyPluginPaths();
  try {
    if (fs.existsSync(PLUGINS_CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(PLUGINS_CONFIG_PATH, 'utf-8'));
    }
  } catch {
    // Corrupted config, start fresh
  }
  return {};
}

export function savePluginsConfig(config) {
  const dir = path.dirname(PLUGINS_CONFIG_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(PLUGINS_CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, error: 'Manifest must be a JSON object' };
  }

  for (const field of REQUIRED_MANIFEST_FIELDS) {
    if (!manifest[field] || typeof manifest[field] !== 'string') {
      return { valid: false, error: `Missing or invalid required field: ${field}` };
    }
  }

  // Sanitize name — only allow alphanumeric, hyphens, underscores
  if (!/^[a-zA-Z0-9_-]+$/.test(manifest.name)) {
    return { valid: false, error: 'Plugin name must only contain letters, numbers, hyphens, and underscores' };
  }

  if (manifest.type && !ALLOWED_TYPES.includes(manifest.type)) {
    return { valid: false, error: `Invalid plugin type: ${manifest.type}. Must be one of: ${ALLOWED_TYPES.join(', ')}` };
  }

  if (manifest.slot && !ALLOWED_SLOTS.includes(manifest.slot)) {
    return { valid: false, error: `Invalid plugin slot: ${manifest.slot}. Must be one of: ${ALLOWED_SLOTS.join(', ')}` };
  }

  // Validate entry is a relative path without traversal
  if (manifest.entry.includes('..') || path.isAbsolute(manifest.entry)) {
    return { valid: false, error: 'Entry must be a relative path without ".."' };
  }

  if (manifest.server !== undefined && manifest.server !== null) {
    if (typeof manifest.server !== 'string' || manifest.server.includes('..') || path.isAbsolute(manifest.server)) {
      return { valid: false, error: 'Server entry must be a relative path string without ".."' };
    }
  }

  if (manifest.toolRenderers !== undefined) {
    // Tool names (e.g. `mcp__myserver__do_thing`) or prefixes ending in `*` that the plugin's
    // frontend module renders in chat through its `renderTool` export.
    if (!Array.isArray(manifest.toolRenderers) || manifest.toolRenderers.length > 50
      || !manifest.toolRenderers.every(p => typeof p === 'string' && /^[A-Za-z0-9_.-]+\*?$/.test(p))) {
      return { valid: false, error: 'toolRenderers must be an array of tool names or prefixes ending in "*"' };
    }
  }

  if (manifest.permissionCardProviders !== undefined) {
    if (!Array.isArray(manifest.permissionCardProviders) || manifest.permissionCardProviders.length > 20
      || !manifest.permissionCardProviders.every(p => typeof p === 'string' && /^(\*|[a-z0-9_-]{1,40})$/.test(p))) {
      return { valid: false, error: 'permissionCardProviders must be an array of provider ids or "*"' };
    }
  }

  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions) || !manifest.permissions.every(p => typeof p === 'string')) {
      return { valid: false, error: 'Permissions must be an array of strings' };
    }
  }

  return { valid: true };
}

const BUILD_TIMEOUT_MS = 60_000;
const NATIVE_REBUILD_TIMEOUT_MS = 180_000;

/**
 * Plugin dependencies are installed by the host, which typically runs with
 * `NODE_ENV=production` (PM2). npm reads that as `--omit=dev`, but plugins
 * compile their own sources, so the build toolchain in devDependencies must be
 * present regardless of how the host was started. `--include=dev` overrides
 * the inference; scripts/self-update.mjs uses the same argument for the host
 * build. `--ignore-scripts` still blocks postinstall hooks.
 */
const PLUGIN_NPM_INSTALL_ARGS = ['install', '--ignore-scripts', '--include=dev'];

/**
 * Runs one npm step of a plugin install with a timeout and captured stderr.
 * `onError` receives an Error whose message names the command and carries the
 * process output, so the settings screen can explain the failure.
 */
function runPluginCommand(command, args, options, onSuccess, onError) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  let settled = false;

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    child.removeAllListeners();
    child.kill();
    onError(new Error(options.timeoutMessage));
  }, options.timeoutMs);

  child.stderr.on('data', (data) => { stderr += data.toString(); });

  child.on('close', (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (code !== 0) {
      return onError(new Error(options.failureMessage(code, stderr.trim())));
    }
    onSuccess();
  });

  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    onError(new Error(`Failed to spawn ${options.spawnName}: ${err.message}`));
  });
}

/** Run `npm run build` if the plugin's package.json declares a build script. */
function runBuildIfNeeded(dir, packageJsonPath, onSuccess, onError) {
  try {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
    if (!pkg.scripts?.build) {
      return onSuccess();
    }
  } catch {
    return onSuccess(); // Unreadable package.json — skip build
  }

  runPluginCommand('npm', ['run', 'build'], {
    cwd: dir,
    timeoutMs: BUILD_TIMEOUT_MS,
    timeoutMessage: 'npm run build timed out',
    spawnName: 'build',
    failureMessage: (code, stderr) => `npm run build failed (exit code ${code}): ${stderr}`,
  }, onSuccess, onError);
}

/**
 * `npm install --ignore-scripts` leaves node-pty without a native binary on
 * Linux: its npm tarball only ships macOS and Windows prebuilds, and the
 * skipped install script is what compiles the addon. Terminal plugins load
 * node-pty as soon as their server starts, so the plugin would install but its
 * server would exit immediately. `npm rebuild node-pty` runs that one known
 * package's install script (prebuild check, then node-gyp) while every other
 * postinstall stays disabled. Skips when the platform already has a usable
 * prebuild or an earlier build.
 */
function rebuildPtyIfNeeded(dir, onSuccess, onError) {
  const ptyDir = path.join(dir, 'node_modules', 'node-pty');
  if (!fs.existsSync(path.join(ptyDir, 'package.json'))) return onSuccess();

  const binaryPaths = [
    path.join(ptyDir, 'build', 'Release', 'pty.node'),
    path.join(ptyDir, 'prebuilds', `${process.platform}-${process.arch}`, 'pty.node'),
  ];
  if (binaryPaths.some((binary) => fs.existsSync(binary))) return onSuccess();

  runPluginCommand('npm', ['rebuild', 'node-pty', '--ignore-scripts=false'], {
    cwd: dir,
    timeoutMs: NATIVE_REBUILD_TIMEOUT_MS,
    timeoutMessage: 'npm rebuild node-pty timed out',
    spawnName: 'native rebuild',
    failureMessage: (code, stderr) => `npm rebuild node-pty failed (exit code ${code}): ${stderr}. `
      + 'Building it needs python3, make and a C++ compiler on the CloudCLI server.',
  }, onSuccess, onError);
}

/**
 * Restore the exec bit on node-pty's prebuilt spawn-helper binaries after
 * `npm install --ignore-scripts` skipped node-pty's postinstall (our plugin
 * installer always installs with that flag). Without +x, pty.spawn fails with
 * posix_spawnp on macOS/Linux and terminal-like plugins die on first use.
 * Used by the install/update chains here and by plugin-registry tests.
 */
/**
 * Repoints absolute symlinks/junctions under `<installed>/node_modules` after
 * the staging directory is renamed into place.
 *
 * npm creates local `file:` dependencies as links on every platform; on
 * Windows the link target is absolute, so a rename invalidates it. Only links
 * whose target sat inside the staging directory are rewritten; registry
 * packages and links to paths outside the plugin are left alone. Walks at most
 * the package and scope levels, which is where npm places dependency links.
 */
function repairLinksAfterMove(stagingDir, installedDir) {
  const stagingPrefix = path.resolve(stagingDir) + path.sep;
  const installedPrefix = path.resolve(installedDir) + path.sep;
  const nodeModulesDir = path.join(installedDir, 'node_modules');

  const repairEntry = (entryPath) => {
    let stat;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      return;
    }
    if (!stat.isSymbolicLink()) return;
    let target;
    try {
      target = fs.readlinkSync(entryPath);
    } catch {
      return;
    }
    const absoluteTarget = path.resolve(path.dirname(entryPath), target);
    if (!absoluteTarget.startsWith(stagingPrefix)) return;
    const newTarget = path.join(installedPrefix, path.relative(stagingPrefix, absoluteTarget));
    try {
      fs.rmSync(entryPath, { recursive: true, force: true });
      fs.symlinkSync(
        newTarget,
        entryPath,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch (error) {
      console.warn(`[Plugins] Could not repair local dependency link ${entryPath}:`, error.message);
    }
  };

  const walk = (directory, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        repairEntry(entryPath);
        continue;
      }
      if (entry.isDirectory() && depth < 2) {
        walk(entryPath, depth + 1);
      }
    }
  };

  walk(nodeModulesDir, 0);
}

export function restoreNativeBinaryExecBits(pluginDir) {
  const prebuildsDir = path.join(pluginDir, 'node_modules', 'node-pty', 'prebuilds');
  if (!fs.existsSync(prebuildsDir)) return;
  try {
    for (const platform of fs.readdirSync(prebuildsDir)) {
      const helper = path.join(prebuildsDir, platform, 'spawn-helper');
      try {
        const st = fs.statSync(helper);
        if (st.isFile() && (st.mode & 0o111) === 0) {
          fs.chmodSync(helper, 0o755);
        }
      } catch { /* best-effort per file */ }
    }
  } catch { /* best-effort */ }
}

export function scanPlugins() {
  const pluginsDir = getPluginsDir();
  const config = getPluginsConfig();
  const plugins = [];

  let entries;
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return plugins;
  }

  const seenNames = new Set();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Skip transient temp directories from in-progress installs
    if (entry.name.startsWith('.tmp-')) continue;

    const manifestPath = path.join(pluginsDir, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;

    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      const validation = validateManifest(manifest);
      if (!validation.valid) {
        console.warn(`[Plugins] Skipping ${entry.name}: ${validation.error}`);
        continue;
      }

      // Skip duplicate manifest names
      if (seenNames.has(manifest.name)) {
        console.warn(`[Plugins] Skipping ${entry.name}: duplicate plugin name "${manifest.name}"`);
        continue;
      }
      seenNames.add(manifest.name);

      // Try to read git remote URL
      let repoUrl = null;
      try {
        const gitConfigPath = path.join(pluginsDir, entry.name, '.git', 'config');
        if (fs.existsSync(gitConfigPath)) {
          const gitConfig = fs.readFileSync(gitConfigPath, 'utf-8');
          const match = gitConfig.match(/url\s*=\s*(.+)/);
          if (match) {
            repoUrl = match[1].trim().replace(/\.git$/, '');
            // Convert SSH URLs to HTTPS
            if (repoUrl.startsWith('git@')) {
              repoUrl = repoUrl.replace(/^git@([^:]+):/, 'https://$1/');
            }
            // Strip embedded credentials (e.g. https://user:pass@host/...)
            repoUrl = sanitizeRepoUrl(repoUrl);
          }
        }
      } catch { /* ignore */ }

      plugins.push({
        name: manifest.name,
        displayName: manifest.displayName,
        version: manifest.version || '0.0.0',
        description: manifest.description || '',
        author: manifest.author || '',
        icon: manifest.icon || 'Puzzle',
        type: manifest.type || 'module',
        slot: manifest.slot || 'tab',
        entry: manifest.entry,
        server: manifest.server || null,
        permissions: manifest.permissions || [],
        toolRenderers: manifest.toolRenderers || [],
        permissionCardProviders: manifest.permissionCardProviders || [],
        enabled: config[manifest.name]?.enabled !== false, // enabled by default
        dirName: entry.name,
        repoUrl,
      });
    } catch (err) {
      console.warn(`[Plugins] Failed to read manifest for ${entry.name}:`, err.message);
    }
  }

  return plugins;
}

export function getPluginDir(name) {
  const plugins = scanPlugins();
  const plugin = plugins.find(p => p.name === name);
  if (!plugin) return null;
  return path.join(getPluginsDir(), plugin.dirName);
}

export function resolvePluginAssetPath(name, assetPath) {
  const pluginDir = getPluginDir(name);
  if (!pluginDir) return null;

  const resolved = path.resolve(pluginDir, assetPath);

  // Prevent path traversal — canonicalize via realpath to defeat symlink bypasses
  if (!fs.existsSync(resolved)) return null;

  const realResolved = fs.realpathSync(resolved);
  const realPluginDir = fs.realpathSync(pluginDir);
  if (!realResolved.startsWith(realPluginDir + path.sep) && realResolved !== realPluginDir) {
    return null;
  }

  return realResolved;
}

export function installPluginFromGit(url) {
  return new Promise((resolve, reject) => {
    if (typeof url !== 'string' || !url.trim()) {
      return reject(new Error('Invalid URL: must be a non-empty string'));
    }
    if (url.startsWith('-')) {
      return reject(new Error('Invalid URL: must not start with "-"'));
    }

    // Extract the repository name for the directory. Git accepts both URLs and
    // local paths (the tests install from a temp repo), so handle the URL
    // pathname, scp-style refs and Windows drive paths alike.
    const urlClean = url.trim();
    let sourcePath = urlClean;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(urlClean)) {
      try {
        sourcePath = new URL(urlClean).pathname;
      } catch {
        // Keep the raw input; the name validation below rejects it.
      }
    }
    const repoName = sourcePath
      .replace(/\.git$/i, '')
      .replace(/\\/g, '/')
      .split('/')
      .filter(Boolean)
      .pop() ?? '';

    if (!repoName || !/^[a-zA-Z0-9_.-]+$/.test(repoName)) {
      return reject(new Error('Could not determine a valid directory name from the URL'));
    }

    const pluginsDir = getPluginsDir();
    const targetDir = path.resolve(pluginsDir, repoName);

    // Ensure the resolved target directory stays within the plugins directory
    if (!targetDir.startsWith(pluginsDir + path.sep)) {
      return reject(new Error('Invalid plugin directory path'));
    }

    if (fs.existsSync(targetDir)) {
      return reject(new Error(`Plugin directory "${repoName}" already exists`));
    }

    // Clone into a temp directory so scanPlugins() never sees a partially-installed plugin
    const tempDir = fs.mkdtempSync(path.join(pluginsDir, `.tmp-${repoName}-`));

    const cleanupTemp = () => {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    };

    const finalize = (manifest) => {
      try {
        fs.renameSync(tempDir, targetDir);
        // npm links local `file:` dependencies with absolute paths on Windows;
        // the rename above would leave those links pointing into the removed
        // staging directory. Repoint them at the installed tree.
        repairLinksAfterMove(tempDir, targetDir);
      } catch (err) {
        cleanupTemp();
        return reject(new Error(`Failed to move plugin into place: ${err.message}`));
      }
      resolve(manifest);
    };

    const gitProcess = spawn('git', ['clone', '--depth', '1', '--', url, tempDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...getPluginGitSpawnOptions(),
    });
    stopPluginGitOnServerExit(gitProcess);

    let stderr = '';
    // Node still emits 'close' after a failed spawn; the 'error' handler has answered by then.
    let gitDidNotStart = false;
    gitProcess.stderr.on('data', (data) => { stderr += data.toString(); });

    gitProcess.on('close', (code) => {
      if (gitDidNotStart) return;
      if (code !== 0) {
        cleanupTemp();
        const error = createPluginGitError('install', code, stderr);
        console.error(`[Plugins] git clone failed (exit code ${code}, ${error.code}):\n${error.details.gitOutput}`);
        return reject(error);
      }

      // Validate manifest exists
      const manifestPath = path.join(tempDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        cleanupTemp();
        return reject(new Error('Cloned repository does not contain a manifest.json'));
      }

      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      } catch {
        cleanupTemp();
        return reject(new Error('manifest.json is not valid JSON'));
      }

      const validation = validateManifest(manifest);
      if (!validation.valid) {
        cleanupTemp();
        return reject(new Error(`Invalid manifest: ${validation.error}`));
      }

      // Reject if another installed plugin already uses this name
      const existing = scanPlugins().find(p => p.name === manifest.name);
      if (existing) {
        cleanupTemp();
        return reject(new Error(`A plugin named "${manifest.name}" is already installed (in "${existing.dirName}")`));
      }

      // Run npm install if package.json exists.
      // --ignore-scripts prevents postinstall hooks from executing arbitrary code;
      // --include=dev keeps the plugin's build toolchain when the host runs with
      // NODE_ENV=production.
      const packageJsonPath = path.join(tempDir, 'package.json');
      if (fs.existsSync(packageJsonPath)) {
        const npmProcess = spawn('npm', PLUGIN_NPM_INSTALL_ARGS, {
          cwd: tempDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });

        npmProcess.on('close', (npmCode) => {
          if (npmCode !== 0) {
            cleanupTemp();
            return reject(new Error(`npm install for ${repoName} failed (exit code ${npmCode})`));
          }
          restoreNativeBinaryExecBits(tempDir);
          rebuildPtyIfNeeded(tempDir, () => {
            runBuildIfNeeded(tempDir, packageJsonPath, () => finalize(manifest), (err) => { cleanupTemp(); reject(err); });
          }, (err) => { cleanupTemp(); reject(err); });
        });

        npmProcess.on('error', (err) => {
          cleanupTemp();
          reject(err);
        });
      } else {
        finalize(manifest);
      }
    });

    gitProcess.on('error', (err) => {
      gitDidNotStart = true;
      cleanupTemp();
      console.error('[Plugins] Failed to spawn git clone:', err.message);
      reject(createPluginGitSpawnError('install', err));
    });
  });
}

export function updatePluginFromGit(name) {
  return new Promise((resolve, reject) => {
    const pluginDir = getPluginDir(name);
    if (!pluginDir) {
      return reject(new Error(`Plugin "${name}" not found`));
    }

    // Only fast-forward to avoid silent divergence
    const gitProcess = spawn('git', ['pull', '--ff-only', '--'], {
      cwd: pluginDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...getPluginGitSpawnOptions(),
    });
    stopPluginGitOnServerExit(gitProcess);

    let stderr = '';
    // Node still emits 'close' after a failed spawn; the 'error' handler has answered by then.
    let gitDidNotStart = false;
    gitProcess.stderr.on('data', (data) => { stderr += data.toString(); });

    gitProcess.on('close', (code) => {
      if (gitDidNotStart) return;
      if (code !== 0) {
        const error = createPluginGitError('update', code, stderr);
        console.error(`[Plugins] git pull failed (exit code ${code}, ${error.code}):\n${error.details.gitOutput}`);
        return reject(error);
      }

      // Re-validate manifest after update
      const manifestPath = path.join(pluginDir, 'manifest.json');
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      } catch {
        return reject(new Error('manifest.json is not valid JSON after update'));
      }

      const validation = validateManifest(manifest);
      if (!validation.valid) {
        return reject(new Error(`Invalid manifest after update: ${validation.error}`));
      }

      // Re-run npm install if package.json exists
      const packageJsonPath = path.join(pluginDir, 'package.json');
      if (fs.existsSync(packageJsonPath)) {
        const npmProcess = spawn('npm', PLUGIN_NPM_INSTALL_ARGS, {
          cwd: pluginDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        npmProcess.on('close', (npmCode) => {
          if (npmCode !== 0) {
            return reject(new Error(`npm install for ${name} failed (exit code ${npmCode})`));
          }
          restoreNativeBinaryExecBits(pluginDir);
          rebuildPtyIfNeeded(pluginDir, () => {
            runBuildIfNeeded(pluginDir, packageJsonPath, () => resolve(manifest), (err) => reject(err));
          }, (err) => reject(err));
        });
        npmProcess.on('error', (err) => reject(err));
      } else {
        resolve(manifest);
      }
    });

    gitProcess.on('error', (err) => {
      gitDidNotStart = true;
      console.error('[Plugins] Failed to spawn git pull:', err.message);
      reject(createPluginGitSpawnError('update', err));
    });
  });
}

export async function uninstallPlugin(name) {
  const pluginDir = getPluginDir(name);
  if (!pluginDir) {
    throw new Error(`Plugin "${name}" not found`);
  }

  // On Windows, file handles may be released slightly after process exit.
  // Retry a few times with a short delay before giving up.
  const MAX_RETRIES = 5;
  const RETRY_DELAY_MS = 500;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      fs.rmSync(pluginDir, { recursive: true, force: true });
      break;
    } catch (err) {
      if (err.code === 'EBUSY' && attempt < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      } else {
        throw err;
      }
    }
  }

  // Remove from config
  const config = getPluginsConfig();
  delete config[name];
  savePluginsConfig(config);
}
