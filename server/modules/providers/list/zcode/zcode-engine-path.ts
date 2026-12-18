/**
 * ZCode Engine Path Resolution
 *
 * ZCode's resolution data (env override, `zcode` binary, platform install
 * locations) on the shared CLI engine path factory. The resolution order,
 * caching, and version probing live in `cli-engine-path.ts`. The engine comes
 * either bundled inside the ZCode App or from the standalone CLI install
 * (`~/.zcode/runtime`); both layouts resolve below.
 *
 * Resolution never throws: "not installed" is a legal state that callers such
 * as the auth provider must degrade to gracefully (integration plan §3.2.4).
 * Only the protocol client turns a missing engine into a request-time error.
 *
 * @module zcode-engine-path
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createCliEnginePathResolver } from '../../shared/engine-path/cli-engine-path.js';

/**
 * Expected ZCode version for protocol compatibility checks. The exact match
 * warns on drift on purpose: a different engine build must re-validate the
 * protocol before the baseline moves again. Current validated version:
 * 0.18.4 (standalone CLI build; the App-bundled 0.18.0 has run the same
 * protocol in production since 2026-11).
 */
const EXPECTED_ZCODE_VERSION = '0.18.4';

/**
 * Default install locations by platform. The engine is a `.cjs` bundle always
 * executed through `node`, so candidates point at `zcode.cjs`. The
 * `~/.zcode/runtime` layout is what the standalone CLI installer (install.sh)
 * writes on every platform; `current` is a symlink to the installed release.
 */
const PLATFORM_CANDIDATES: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    path.join(os.homedir(), 'Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'),
    path.join(os.homedir(), '.zcode', 'runtime', 'current', 'agent', 'zcode.cjs'),
  ],
  win32: [
    path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    path.join(os.homedir(), '.zcode', 'runtime', 'current', 'agent', 'zcode.cjs'),
  ],
  linux: [
    path.join(os.homedir(), '.local', 'share', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    path.join(os.homedir(), '.zcode', 'cli', 'zcode.cjs'),
    path.join(os.homedir(), '.zcode', 'runtime', 'current', 'agent', 'zcode.cjs'),
    '/usr/local/lib/zcode/cli/zcode.cjs',
    '/opt/zcode/cli/zcode.cjs',
  ],
};

/** Matches the app version in an XML `Info.plist`; a binary plist does not match. */
const APP_SHORT_VERSION_PATTERN = /<key>CFBundleShortVersionString<\/key>\s*<string>\s*(\d+\.\d+\.\d+[^<\s]*)\s*<\/string>/;

/** How many leading bytes the engine-file check reads for the shebang line. */
const ENGINE_FILE_SNIFF_BYTES = 256;

/**
 * Whether `filePath` is a file the supervisor can launch as the engine. The
 * supervisor spawns the resolved path as `node <path> ...`, so a shell script
 * is fatal at startup: the standalone CLI installer writes `~/.local/bin/zcode`
 * as an `#!/usr/bin/env sh` wrapper around the bundled `zcode.mjs`, and
 * `which zcode` would otherwise settle on it. Accepts a `node` shebang and
 * non-shebang files (the `.cjs` bundle starts with ordinary code); rejects
 * shebangs naming any other interpreter. Never throws.
 */
function isNodeExecutableFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const bytes = Buffer.alloc(ENGINE_FILE_SNIFF_BYTES);
    const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const head = bytes.subarray(0, read).toString('utf8');
    if (!head.startsWith('#!')) {
      return true;
    }
    const newline = head.indexOf('\n');
    const shebang = newline === -1 ? head : head.slice(0, newline);
    return shebang.includes('node');
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

const resolver = createCliEnginePathResolver({
  logTag: '[ZCode]',
  envVars: ['CLOUDCLI_ZCODE_ENGINE'],
  whichBinary: 'zcode',
  platformCandidates: PLATFORM_CANDIDATES,
  isValidPath: (filePath) => {
    try {
      return fs.statSync(filePath).isFile() && isNodeExecutableFile(filePath);
    } catch {
      return false;
    }
  },
  versionProbe: {
    invocations: [
      (enginePath) => ({ command: 'node', args: [enginePath, '--version'] }),
      (enginePath) => ({ command: 'node', args: [enginePath, 'version'] }),
    ],
    timeoutMs: 5000,
    parse: (output) => output.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null,
  },
  // The protocol client resolves the engine on the request path; the version
  // probe must never block the first spawn (previously up to 2×5s synchronous).
  eagerVersionProbe: true,
  expectedVersion: EXPECTED_ZCODE_VERSION,
});

/**
 * Resolves the ZCode engine entry path.
 *
 * Resolution order: CLOUDCLI_ZCODE_ENGINE override (dev/test) →
 * `which zcode` (the standalone CLI installs a shell wrapper there, which the
 * file check rejects) → platform install locations.
 * Results (including "not found") are cached for the process lifetime; the
 * cache is only cleared by `clearEnginePathCache`.
 *
 * Consumers: zcode auth provider (install detection + login command),
 * zcode protocol client (subprocess spawn), and
 * `server/modules/providers/tests/zcode-engine-path.test.ts`.
 *
 * @returns Absolute path to `zcode.cjs`, or `null` when ZCode is not installed.
 */
export const tryResolveEnginePath = resolver.tryResolveEnginePath;

/**
 * Gets the detected ZCode CLI version. The probe runs asynchronously right
 * after the first successful resolve, so the first calls may return null;
 * later calls return the cached semver. Never throws.
 *
 * Consumers: zcode auth provider (status `method` annotation) and zcode
 * protocol client (startup diagnostics).
 */
export const getEngineVersion = resolver.getEngineVersion;

/**
 * Clears the cached engine path and version.
 *
 * Consumers: `server/modules/providers/tests/zcode-engine-path.test.ts`
 * (isolation between resolution-order cases). Production code relies on the
 * cache being stable for the process lifetime.
 */
export const clearEnginePathCache = resolver.clearEnginePathCache;

/**
 * Reads the version of the ZCode App bundle that ships this engine, from
 * `Contents/Info.plist` two levels above `Contents/Resources/glm/zcode.cjs`.
 * The app's version differs from the engine's own (3.17.2 vs 0.17.1). Returns
 * null when the engine is not inside an app bundle: an override path, or a
 * non-macOS install, where the engine keeps its own version.
 *
 * Sole consumer: the desktop-credentials format check in zcode-credentials.ts,
 * which compares this version against 3.18.2 to pick the project-token auth
 * branch. It is no longer injected as `ZCODE_APP_VERSION` — the engine now
 * stamps model requests with its own version, and the trial-plan gateway
 * rejects those (see buildZCodeEngineSpawnEnv).
 */
export function readZCodeAppVersion(enginePath: string): string | null {
  const infoPlistPath = path.resolve(path.dirname(enginePath), '..', '..', 'Info.plist');
  try {
    return fs.readFileSync(infoPlistPath, 'utf8').match(APP_SHORT_VERSION_PATTERN)?.[1] ?? null;
  } catch {
    return null;
  }
}
