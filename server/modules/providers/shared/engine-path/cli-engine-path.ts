/**
 * CLI Engine Path Resolver Factory
 *
 * One parameterized resolver for locating a provider's CLI engine binary:
 * environment overrides → PATH lookup (`which`/`where`) → platform install
 * locations, with module-level caching, TTL-bounded negative caching, and an
 * optional asynchronous version probe.
 *
 * Extracted from the twin `antigravity-engine-path` / `zcode-engine-path`
 * modules, whose resolution order, caching, and version probing were ~80%
 * identical; each provider now contributes only its data (env names, binary
 * name, platform paths, path-validity rule, probe shape).
 *
 * @module cli-engine-path
 */

import { spawnSync as nodeSpawnSync } from 'node:child_process';
import path from 'node:path';
import { setImmediate as waitForImmediate } from 'node:timers/promises';

import { runCliVersionProbe } from '@/shared/utils.js';

import { DEFAULT_NEGATIVE_PROBE_TTL_MS } from '../installation/cli-installation-probe.js';

/**
 * One version probe attempt, built from the resolved engine path.
 *
 * Consumers: antigravity/zcode engine-path modules when describing how their
 * CLI reports its version (direct `--version` vs `node engine.cjs version`).
 */
export type CliEngineVersionProbeInvocation = (enginePath: string) => {
  command: string;
  args: string[];
};

/**
 * Describes how to read a CLI engine's version.
 *
 * Invocations run in order until one exits 0 with a parseable version; the
 * parser receives combined stdout+stderr.
 */
export type CliEngineVersionProbe = {
  /** Probe attempts in order. */
  invocations: CliEngineVersionProbeInvocation[];
  /** Per-invocation timeout in milliseconds. */
  timeoutMs: number;
  /** Extracts the version string; returns null when the output is unusable. */
  parse: (output: string) => string | null;
};

/**
 * Per-provider resolution data for one CLI engine.
 *
 * Consumers: antigravity-engine-path and zcode-engine-path (the only two
 * adapters today); future CLI-type providers add theirs the same way.
 */
export type CliEnginePathResolverConfig = {
  /** Log tag prefixing diagnostics (e.g. '[ZCode]'). */
  logTag: string;
  /** Environment variable overrides, tried in order. */
  envVars: string[];
  /** Binary name looked up on PATH via `which` (or `where` on Windows). */
  whichBinary: string;
  /** Default install locations per platform. */
  platformCandidates: Partial<Record<NodeJS.Platform, string[]>>;
  /** Path validity rule: executable-bit check for native binaries, regular-file check for `.cjs` bundles. */
  isValidPath: (filePath: string) => boolean;
  /**
   * Maps a found candidate to the binary to spawn before validation, e.g. a
   * Windows npm shim (`opencode`, `opencode.cmd`) to the native `.exe` it
   * wraps, which `spawn` without a shell cannot execute. Defaults to identity.
   */
  toEnginePath?: (filePath: string) => string;
  /** Optional version probe. */
  versionProbe?: CliEngineVersionProbe;
  /**
   * Runs the probe asynchronously right after the first successful resolve so
   * request paths never block on version detection. When omitted, callers explicitly await the first probe.
   */
  eagerVersionProbe?: boolean;
  /** Diagnostic-only expected version; a mismatch logs exactly one warning. */
  expectedVersion?: string;
};

/**
 * The three functions a provider's engine-path module re-exports.
 *
 * `tryResolveEnginePath` never throws ("not installed" is a legal state) and
 * caches a resolved path for the process lifetime, while a negative result is
 * cached only until the shared negative TTL elapses (users install the CLI
 * right after seeing "not installed"; nothing clears this cache in
 * production, so a permanent negative would force a server restart).
 * `getEngineVersion` returns the cached probe result only; the probe itself
 * runs asynchronously off the request path.
 */
export type CliEnginePathResolver = {
  tryResolveEnginePath: () => string | null;
  getEngineVersion: () => string | null;
  readEngineVersion: () => Promise<string | null>;
  /** Update runs need the eager probe result before comparing versions. */
  waitForVersionProbe: () => Promise<void>;
  clearEnginePathCache: () => void;
};

// Globally unique invalidation generations, shared only by that resolver.
let nextProbeGeneration = 0;

/**
 * Creates one provider's engine path resolver from its resolution data.
 *
 * Consumers: antigravity-engine-path and zcode-engine-path. Tests may inject
 * `spawnSync` to stub subprocesses and `now` to control the negative TTL;
 * production uses the defaults.
 */
export function createCliEnginePathResolver(
  config: CliEnginePathResolverConfig,
  dependencies: { spawnSync?: typeof nodeSpawnSync; probeVersion?: typeof runCliVersionProbe; now?: () => number } = {},
): CliEnginePathResolver {
  const spawnSync = dependencies.spawnSync ?? nodeSpawnSync;
  const now = dependencies.now ?? Date.now;
  const probeVersion = dependencies.probeVersion ?? runCliVersionProbe;

  /** Resolved engine path, cached for the process lifetime once found. */
  let cachedEnginePath: string | null = null;
  /** When the last failed resolution happened; `null` = no negative cache. */
  let negativeResolvedAt: number | null = null;
  let cachedVersion: string | null = null;
  let versionProbe: Promise<void> | undefined;
  let generation = 0;

  function accept(candidate: string): string | null {
    const enginePath = config.toEnginePath ? config.toEnginePath(candidate) : candidate;
    return config.isValidPath(enginePath) ? path.resolve(enginePath) : null;
  }

  function resolveFromEnv(): string | null {
    for (const envVar of config.envVars) {
      const envPath = process.env[envVar]?.trim();
      const resolved = envPath ? accept(envPath) : null;
      if (resolved) {
        return resolved;
      }
    }
    return null;
  }

  function resolveFromWhich(): string | null {
    const whichCommand = process.platform === 'win32' ? 'where' : 'which';
    try {
      const result = spawnSync(whichCommand, [config.whichBinary], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      if (result.status !== 0) {
        return null;
      }
      // `where` lists every PATHEXT match (`opencode`, `opencode.cmd`, ...);
      // take the first one that validates rather than only the first line.
      for (const rawLine of (result.stdout ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        const resolved = line ? accept(line) : null;
        if (resolved) {
          return resolved;
        }
      }
    } catch {
      // PATH lookup unavailable or failed; fall through to platform paths.
    }
    return null;
  }

  function resolveFromPlatformPaths(): string | null {
    for (const candidate of config.platformCandidates[process.platform] ?? []) {
      const resolved = accept(candidate);
      if (resolved) {
        return resolved;
      }
    }
    return null;
  }

  async function runVersionProbe(enginePath: string, revision: number): Promise<void> {
    const probe = config.versionProbe;
    if (!probe || cachedVersion) {
      return;
    }

    for (const buildInvocation of probe.invocations) {
      try {
        const { command, args } = buildInvocation(enginePath);
        const result = await probeVersion(command, args, probe.timeoutMs, true, revision);
        if (generation !== revision || cachedEnginePath !== enginePath) return;
        if (result.status !== 0 || result.failed) {
          continue;
        }
        const detected = probe.parse(`${result.stdout ?? ''}${result.stderr ?? ''}`);
        if (detected) {
          cachedVersion = detected;
          if (config.expectedVersion && detected !== config.expectedVersion) {
            console.warn(
              `${config.logTag} Version mismatch: expected ${config.expectedVersion}, detected ${detected}. `
              + 'Protocol compatibility issues may occur.',
            );
          }
          return;
        }
      } catch {
        // Probe failed - try the next invocation form.
      }
    }
  }

  /**
   * Warms the version cache off the request path (eager mode only): the first
   * successful resolve schedules the probe for the next tick instead of
   * blocking the caller for up to one probe timeout per invocation.
   */
  function scheduleVersionProbe(enginePath: string): void {
    if (!config.versionProbe || versionProbe || cachedVersion) {
      return;
    }
    const revision = generation;
    versionProbe = waitForImmediate().then(async () => {
      if (generation === revision && cachedEnginePath === enginePath) await runVersionProbe(enginePath, revision);
    });
  }

  function tryResolveEnginePath(): string | null {
    if (cachedEnginePath !== null) {
      return cachedEnginePath;
    }
    if (negativeResolvedAt !== null && now() - negativeResolvedAt < DEFAULT_NEGATIVE_PROBE_TTL_MS) {
      return null;
    }

    const resolved = resolveFromEnv() ?? resolveFromWhich() ?? resolveFromPlatformPaths();
    if (resolved) {
      cachedEnginePath = resolved;
      if (config.eagerVersionProbe) scheduleVersionProbe(resolved);
      return resolved;
    }

    negativeResolvedAt = now();
    return null;
  }

  function getEngineVersion(): string | null {
    const enginePath = tryResolveEnginePath();
    if (!enginePath) {
      return null;
    }
    return cachedVersion;
  }

  async function readEngineVersion(): Promise<string | null> {
    const enginePath = tryResolveEnginePath();
    if (!enginePath) return null;
    const revision = generation;
    scheduleVersionProbe(enginePath);
    await versionProbe;
    if (revision !== generation) return null;
    // The lazy variant retried failed/unparseable probes on the next demand.
    if (!config.eagerVersionProbe && !cachedVersion) versionProbe = undefined;
    return cachedVersion;
  }

  function clearEnginePathCache(): void {
    generation = ++nextProbeGeneration;
    cachedEnginePath = null;
    negativeResolvedAt = null;
    cachedVersion = null;
    versionProbe = undefined;
  }

  return {
    tryResolveEnginePath,
    getEngineVersion,
    readEngineVersion,
    waitForVersionProbe: () => versionProbe ?? Promise.resolve(),
    clearEnginePathCache,
  };
}
