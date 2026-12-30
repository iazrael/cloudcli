import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { probeCliVersion } from '@/shared/utils.js';
import type { CliVersionProbe } from '@/shared/types.js';

/**
 * Extensions of the Codex npm package's launcher. A JS launcher has to run
 * under `process.execPath`; anything else is a native binary or a PATH command
 * that `spawn` executes directly.
 */
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

/**
 * How to start one Codex CLI.
 *
 * Consumers: `codex-app-server.client.ts` (chat and one-shot app-server
 * processes), `codex-auth.provider.ts` (the version in the auth status),
 * `codex-quota.provider.ts` (rate-limit reads) and `provider-cli.service.ts`
 * (the settings row's "why is there no update" answer).
 */
export type CodexCliLaunchSpec = {
  /** Executable to spawn: `process.execPath` for a JS launcher, otherwise the CLI itself. */
  command: string;
  /** Arguments that precede the subcommand; the launcher path when `command` is node. */
  prefixArgs: string[];
  /** `override` when `CODEX_CLI_PATH` supplied this CLI, `bundled` for the `@openai/codex` dependency. */
  source: 'override' | 'bundled';
  /** Version without probing again: the override's probed version, or the bundled package's version. */
  version: string | null;
};

/** Resolved once per process: the bundled package cannot change without a restart. */
let bundledSpec: CodexCliLaunchSpec | null | undefined;

/**
 * One entry per `CODEX_CLI_PATH` value. Every app-server open resolves a
 * launch spec, and probing `--version` costs a process start; the entry is
 * keyed by the normalized configured value so a changed variable is resolved
 * afresh.
 */
const overrideSpecs = new Map<string, CodexCliLaunchSpec | null>();
const pendingOverrideSpecs = new Map<string, Promise<{ spec: CodexCliLaunchSpec | null; probe?: CliVersionProbe }>>();

/**
 * Resolves the Codex CLI to run: `CODEX_CLI_PATH` when configured, otherwise
 * the `@openai/codex` build this CloudCLI version was verified against.
 *
 * The override is kept only when it runs and is not older than the bundled
 * package: the app-server protocol this code speaks is verified against that
 * version, so a broken or older CLI falls back to the bundled one with a
 * warning instead of failing halfway through a chat. Returns null when neither
 * is available, which every consumer reports as "Codex is not installed".
 *
 * Primary consumer: `resolveCodexLauncher()` in `codex-app-server.client.ts`;
 * the auth and quota providers and the CLI status service call it too.
 */
export function resolveCodexCliLaunchSpec(env: NodeJS.ProcessEnv = process.env): CodexCliLaunchSpec | null | Promise<CodexCliLaunchSpec | null> {
  const selected = resolveCodexSelection(env);
  return selected instanceof Promise ? selected.then(result => result.spec) : selected.spec;
}

type CodexSelection = { spec: CodexCliLaunchSpec | null; probe?: CliVersionProbe };

function resolveCodexSelection(env: NodeJS.ProcessEnv): CodexSelection | Promise<CodexSelection> {
  const configured = stripWrappingQuotes((env.CODEX_CLI_PATH ?? '').trim());
  if (!configured) return { spec: resolveBundledSpec() };

  const normalized = normalizeOverrideConfiguredPath(configured, env);
  if (overrideSpecs.has(normalized)) return { spec: overrideSpecs.get(normalized) ?? null };
  let pending = pendingOverrideSpecs.get(normalized);
  if (!pending) {
    pending = resolveOverrideSpec(normalized).then(result => {
      overrideSpecs.set(normalized, result.spec);
      return result;
    }).finally(() => pendingOverrideSpecs.delete(normalized));
    pendingOverrideSpecs.set(normalized, pending);
  }
  return pending;
}

/** Auth status consumes the initial override verification instead of launching
 * the exact same version command again; a later independent status still probes
 * the selected executable to notice a changed or broken installation. */
export async function probeCodexCliStatus(): Promise<CliVersionProbe> {
  const { spec, probe } = await resolveCodexSelection(process.env);
  if (!spec) return { installed: false, exitCode: null, version: null };
  return probe ?? probeCliVersion(spec.command, [...spec.prefixArgs, '--version']);
}

/**
 * Whether the CLI actually in use came from `CODEX_CLI_PATH`. False when the
 * variable is unset, empty, or its CLI fell back to the bundled build.
 *
 * Consumer: `provider-cli.service.ts`, which reports `external` instead of
 * `bundled` as the reason no update is offered.
 */
export async function isCodexCliOverrideActive(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return (await resolveCodexCliLaunchSpec(env))?.source === 'override';
}

/**
 * Whether `candidate` is a JS launcher that must run under node rather than be
 * executed directly.
 *
 * Consumer: `openCodexAppServer`, which receives a launcher path from the
 * `codexAppServer.resolveLauncher()` test seam and has to pick the spawn shape.
 */
export function isCodexScriptLauncher(candidate: string): boolean {
  return SCRIPT_EXTENSIONS.has(path.extname(candidate).toLowerCase());
}

async function resolveOverrideSpec(configured: string): Promise<{ spec: CodexCliLaunchSpec | null; probe?: CliVersionProbe }> {
  const spec = buildOverrideSpec(configured);
  const probe = await probeCliVersion(spec.command, [...spec.prefixArgs, '--version']);

  if (!probe.installed || probe.exitCode !== 0) {
    const reason = probe.installed ? `it exited with code ${probe.exitCode}` : 'it could not be started';
    return { spec: fallbackToBundled(`${configured} was ignored because ${reason}`) };
  }

  if (!probe.version) {
    console.warn(`[Codex] Using ${configured} from CODEX_CLI_PATH without a version check: its --version output is not a version.`);
    return { spec, probe };
  }

  const bundledVersion = readBundledVersion();
  if (bundledVersion && isOlderVersion(probe.version, bundledVersion)) {
    return { spec: fallbackToBundled(
      `${configured} reports ${probe.version}, older than the bundled ${bundledVersion}`,
    ) };
  }

  return { spec: { ...spec, version: probe.version }, probe };
}

function buildOverrideSpec(configured: string): CodexCliLaunchSpec {
  if (isCodexScriptLauncher(configured)) {
    return { command: process.execPath, prefixArgs: [configured], source: 'override', version: null };
  }
  // A bare command name that PATH resolution could not pin still resolves
  // through PATH by spawn, like the CLIs of the other providers.
  return { command: configured, prefixArgs: [], source: 'override', version: null };
}

function resolveBundledSpec(): CodexCliLaunchSpec | null {
  if (bundledSpec !== undefined) {
    return bundledSpec;
  }
  try {
    const launcherPath = createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js');
    bundledSpec = {
      command: process.execPath,
      prefixArgs: [launcherPath],
      source: 'bundled',
      version: readBundledVersion(),
    };
  } catch {
    bundledSpec = null;
  }
  return bundledSpec;
}

/** The version the repository pins; null when the package is missing or malformed. */
function readBundledVersion(): string | null {
  try {
    const manifest = createRequire(import.meta.url)('@openai/codex/package.json') as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

function fallbackToBundled(reason: string): CodexCliLaunchSpec | null {
  console.warn(`[Codex] CODEX_CLI_PATH ignored: ${reason}; falling back to the bundled build.`);
  return resolveBundledSpec();
}

/** Ordered `major.minor.patch` comparison; a prerelease suffix is ignored. */
function isOlderVersion(candidate: string, reference: string): boolean {
  const parsedCandidate = parseVersion(candidate);
  const parsedReference = parseVersion(reference);
  if (!parsedCandidate || !parsedReference) {
    return false;
  }
  for (let index = 0; index < 3; index += 1) {
    if (parsedCandidate[index] !== parsedReference[index]) {
      return parsedCandidate[index] < parsedReference[index];
    }
  }
  return false;
}

function parseVersion(value: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Resolves a relative `CODEX_CLI_PATH` against the server's working directory
 * and a bare command name against `env.PATH` once at configuration time, so
 * shells and app-servers spawned in another project directory still launch
 * the exact CLI that was probed. A bare name must be pinned because the pty
 * reorders PATH for shells (npm global bin first), so a name left bare could
 * be detected on one binary and started on another. A name PATH resolution
 * cannot find stays untouched, and the probe's not-installed fallback applies.
 *
 * Consumer: `resolveCodexCliLaunchSpec`, whose `env` defaults to
 * `process.env` in production.
 */
function normalizeOverrideConfiguredPath(configured: string, env: NodeJS.ProcessEnv): string {
  const hasPathSeparator = configured.includes('/') || configured.includes('\\');
  if (hasPathSeparator || path.isAbsolute(configured) || isCodexScriptLauncher(configured)) {
    return path.resolve(configured);
  }
  return resolveCommandOnPath(configured, env) ?? configured;
}

/**
 * Resolves a bare command name to the absolute path `spawn` would pick: the
 * first `env.PATH` entry holding a regular executable file (`PATHEXT`
 * appended on Windows). Returns null when nothing matches. In production
 * `env` is `process.env`, so this mirrors the version probe's own lookup;
 * tests pass a fixture PATH pointing at fake CLIs.
 *
 * Consumer: `normalizeOverrideConfiguredPath`, pinning bare `CODEX_CLI_PATH`
 * names so the probed CLI and the one shells launch cannot diverge.
 */
function resolveCommandOnPath(command: string, env: NodeJS.ProcessEnv): string | null {
  const searchPath = env.PATH;
  if (searchPath === undefined) {
    return null;
  }
  const extensions = process.platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
    : [''];
  for (const directory of searchPath.split(path.delimiter)) {
    // An empty POSIX PATH entry searches the current working directory.
    if (!directory && process.platform === 'win32') continue;
    for (const extension of extensions) {
      const candidate = path.resolve(directory, `${command}${extension}`);
      try {
        if (!fs.statSync(candidate).isFile()) {
          continue;
        }
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Not a file here (or not executable); try the next PATH entry.
      }
    }
  }
  return null;
}

/** An operator-supplied path is often pasted with quotes from a shell or config file. */
function stripWrappingQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}
