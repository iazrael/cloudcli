#!/usr/bin/env node
/**
 * Single-flight incremental reindex runner for a local `qmd` knowledge base.
 *
 * Designed to run out-of-band from CloudCLI's request path (triggered manually, from
 * `ingest:reflow` post-hooks, or via macOS `launchd` / cron during off-peak hours):
 *
 * 1. Acquires an atomic directory lock (`~/.cloudcli/qmd-index.lock` by default) with
 *    PID liveness + stale-lock recovery so concurrent triggers never run two `qmd embed`
 *    processes at once on a 16GB machine.
 * 2. Runs `qmd update` (always fast, SQLite FTS5 mtime/hash incremental scan).
 * 3. Conditionally runs `qmd embed --max-docs-per-batch <n> --max-batch-mb <n>` only when
 *    enabled (`--embed` or `CLOUDCLI_BOT_QMD_SEARCH_MODE=hybrid|deep`), lowering child
 *    process scheduling priority (`nice`) to protect interactive foreground workloads.
 * 4. Skips `qmd embed` automatically when `qmd update` reports no indexed changes and
 *    `qmd status` shows zero documents pending embedding (unless `--force-embed` is passed).
 *
 * Usage:
 *   node scripts/ops/qmd-reindex.mjs
 *   node scripts/ops/qmd-reindex.mjs --embed --max-docs-per-batch 32 --max-batch-mb 8
 *   node scripts/ops/qmd-reindex.mjs --pull --embed --qmd-bin /opt/homebrew/bin/qmd
 *   node scripts/ops/qmd-reindex.mjs --dry-run
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_LOCK_DIR = path.join(os.homedir(), '.cloudcli', 'qmd-index.lock');
const DEFAULT_STALE_LOCK_MS = 2 * 60 * 60 * 1000;
const LOCK_OWNER_GRACE_MS = 5_000;
const DEFAULT_MAX_DOCS_PER_BATCH = 32;
const DEFAULT_MAX_BATCH_MB = 8;
const DEFAULT_NICE_PRIORITY = 10;
const CHILD_KILL_ESCALATION_MS = 3_000;

function printHelp() {
  process.stdout.write(`Usage: node qmd-reindex.mjs [options]

Options:
  --embed                     Run \`qmd embed\` after \`qmd update\` when pending docs exist
  --no-embed                  Skip \`qmd embed\` even if CLOUDCLI_BOT_QMD_SEARCH_MODE is hybrid/deep
  --force-embed               Always run \`qmd embed\` when --embed is active (skip pending check)
  --pull                      Pass \`--pull\` to \`qmd update\`
  --index <name>              Forward \`--index <name>\` to \`qmd\`
  --qmd-bin <path>            Explicit path to \`qmd\` binary (default: $QMD_BIN or "qmd")
  --max-docs-per-batch <n>    Cap docs loaded per embed batch (default: ${DEFAULT_MAX_DOCS_PER_BATCH})
  --max-batch-mb <n>          Cap UTF-8 MB loaded per embed batch (default: ${DEFAULT_MAX_BATCH_MB})
  --lock-dir <path>           Single-flight lock directory (default: ${DEFAULT_LOCK_DIR})
  --stale-ms <ms>             Max age before treating unreadable lock as stale (default: ${DEFAULT_STALE_LOCK_MS})
  --nice <n>                  POSIX nice increment 0..19 for child \`qmd\` processes (default: ${DEFAULT_NICE_PRIORITY})
  --dry-run                   Print planned commands without modifying lock or running \`qmd\`
  --quiet                     Suppress informational logs (errors still print to stderr)
  -h, --help                  Show this help message
`);
}

function parsePositiveInt(raw, flagName, fallback) {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected positive integer).`);
  }
  return parsed;
}

function parseNonNegativeInt(raw, flagName, fallback, max) {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected integer 0..${max}).`);
  }
  return parsed;
}

function defaultEmbedFromEnv(env) {
  const explicit = env.QMD_REINDEX_EMBED?.trim().toLowerCase();
  if (explicit === '1' || explicit === 'true' || explicit === 'yes') {
    return true;
  }
  if (explicit === '0' || explicit === 'false' || explicit === 'no') {
    return false;
  }
  const mode = env.CLOUDCLI_BOT_QMD_SEARCH_MODE?.trim().toLowerCase();
  return mode === 'hybrid' || mode === 'deep';
}

function parseCliArgs(argv, env = process.env) {
  const options = {
    embed: defaultEmbedFromEnv(env),
    forceEmbed: false,
    pull: false,
    indexName: env.QMD_INDEX?.trim() || '',
    qmdBin: env.QMD_BIN?.trim() || 'qmd',
    maxDocsPerBatch: parsePositiveInt(
      env.QMD_EMBED_MAX_DOCS_PER_BATCH,
      'QMD_EMBED_MAX_DOCS_PER_BATCH',
      DEFAULT_MAX_DOCS_PER_BATCH,
    ),
    maxBatchMb: parsePositiveInt(
      env.QMD_EMBED_MAX_BATCH_MB,
      'QMD_EMBED_MAX_BATCH_MB',
      DEFAULT_MAX_BATCH_MB,
    ),
    lockDir: env.QMD_REINDEX_LOCK_DIR?.trim() || DEFAULT_LOCK_DIR,
    staleMs: parsePositiveInt(env.QMD_REINDEX_STALE_MS, 'QMD_REINDEX_STALE_MS', DEFAULT_STALE_LOCK_MS),
    nice: parseNonNegativeInt(env.QMD_REINDEX_NICE, 'QMD_REINDEX_NICE', DEFAULT_NICE_PRIORITY, 19),
    dryRun: false,
    quiet: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readValue = () => {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return next;
    };

    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--embed':
        options.embed = true;
        break;
      case '--no-embed':
        options.embed = false;
        break;
      case '--force-embed':
        options.forceEmbed = true;
        break;
      case '--pull':
        options.pull = true;
        break;
      case '--index':
        options.indexName = readValue().trim();
        break;
      case '--qmd-bin':
        options.qmdBin = readValue().trim();
        break;
      case '--max-docs-per-batch':
        options.maxDocsPerBatch = parsePositiveInt(readValue(), arg, DEFAULT_MAX_DOCS_PER_BATCH);
        break;
      case '--max-batch-mb':
        options.maxBatchMb = parsePositiveInt(readValue(), arg, DEFAULT_MAX_BATCH_MB);
        break;
      case '--lock-dir':
        options.lockDir = path.resolve(readValue());
        break;
      case '--stale-ms':
        options.staleMs = parsePositiveInt(readValue(), arg, DEFAULT_STALE_LOCK_MS);
        break;
      case '--nice':
        options.nice = parseNonNegativeInt(readValue(), arg, DEFAULT_NICE_PRIORITY, 19);
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    // EPERM means the process exists under another user; ESRCH means it is gone.
    return code === 'EPERM';
  }
}

function readLockOwner(lockDir) {
  const ownerFile = path.join(lockDir, 'owner.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.pid)) {
      return parsed;
    }
  } catch {
    // Missing or partially written owner file.
  }
  return null;
}

function acquireSingleFlightLock(lockDir, staleMs, log) {
  const parentDir = path.dirname(lockDir);
  fs.mkdirSync(parentDir, { recursive: true });

  const ownerPayload = JSON.stringify(
    {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: os.hostname(),
    },
    null,
    2,
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
      const ownerFile = path.join(lockDir, 'owner.json');
      const tmpOwner = `${ownerFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmpOwner, ownerPayload, 'utf8');
      fs.renameSync(tmpOwner, ownerFile);
      return {
        acquired: true,
        release() {
          try {
            const currentOwner = readLockOwner(lockDir);
            if (!currentOwner || currentOwner.pid === process.pid) {
              fs.rmSync(lockDir, { recursive: true, force: true });
            }
          } catch (error) {
            log(`failed to release lock ${lockDir}: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
      };
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      if (code !== 'EEXIST') {
        throw error;
      }

      const owner = readLockOwner(lockDir);
      if (owner && isPidAlive(owner.pid)) {
        return {
          acquired: false,
          reason: `active pid ${owner.pid} (started ${owner.startedAt ?? 'unknown'})`,
        };
      }

      let lockAgeMs = 0;
      try {
        lockAgeMs = Date.now() - fs.statSync(lockDir).mtimeMs;
      } catch {
        // Lock disappeared concurrently; retry once.
        continue;
      }

      if (!owner && lockAgeMs < LOCK_OWNER_GRACE_MS) {
        return {
          acquired: false,
          reason: `recent lock initialization (${Math.round(lockAgeMs)}ms old)`,
        };
      }

      if (!owner && lockAgeMs < staleMs) {
        return {
          acquired: false,
          reason: `lock held without readable owner.json (${Math.round(lockAgeMs / 1000)}s old)`,
        };
      }

      log(
        owner
          ? `reclaiming stale lock from dead pid ${owner.pid}`
          : `reclaiming expired lock (${Math.round(lockAgeMs / 1000)}s old)`,
      );
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  }

  return { acquired: false, reason: 'concurrent lock contention' };
}

function buildQmdArgs(baseArgs, indexName) {
  return indexName ? ['--index', indexName, ...baseArgs] : baseArgs;
}

function isExecutableFile(candidate) {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves `qmd` across `PATH` plus common macOS/Linux user install dirs so `launchd`
 * (which starts with a minimal `/usr/bin:/bin` PATH) finds the binary without boilerplate.
 */
function resolveQmdBin(requestedBin, env = process.env) {
  if (requestedBin.includes(path.sep) || requestedBin.includes('/')) {
    return requestedBin;
  }
  const pathEntries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const homeDir = os.homedir();
  const fallbackDirs = [
    path.join(homeDir, 'Library', 'pnpm'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of [...pathEntries, ...fallbackDirs]) {
    const candidate = path.join(dir, requestedBin);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return requestedBin;
}

function runCommand(bin, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    options.onSpawn?.(child);

    if (options.nice > 0 && typeof child.pid === 'number') {
      try {
        os.setPriority(child.pid, options.nice);
      } catch {
        // Non-fatal if OS/sandbox disallows priority adjustment.
      }
    }

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      const text = String(chunk);
      stdout += text;
      if (options.streamOutput && !options.quiet) {
        process.stdout.write(text);
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr += text;
      if (options.streamOutput && !options.quiet) {
        process.stderr.write(text);
      }
    });

    child.on('error', (error) => {
      options.onExit?.(child);
      reject(error);
    });

    child.on('close', (code, signal) => {
      options.onExit?.(child);
      resolve({ code: code ?? (signal ? 1 : 0), signal, stdout, stderr });
    });
  });
}

/**
 * Inspects `qmd status` output to check whether any documents still need embedding.
 * Handles both `qmd 2.9+` (`Documents` / `Total:` / `Vectors:` with `Pending: N need embedding`
 * printed only when `needsEmbedding > 0`) and explicit `Pending: 0` formats.
 * Returns `true` (safe fallback: let `qmd embed` verify incrementally) on unrecognized format.
 */
function hasPendingEmbeddingsFromStatus(statusText) {
  const clean = statusText.replace(/\u001b\[[0-9;]*m/g, '');
  const normalized = clean.toLowerCase();
  if (/pending:\s*[1-9]\d*\s+need\s+embedding/i.test(clean)) {
    return true;
  }
  if (/\b[1-9]\d*\s+(?:docs?|documents?|chunks?)\s+(?:pending|need(?:ing)?\s+embedding)\b/.test(normalized)) {
    return true;
  }
  if (/pending(?:\s+embeddings?)?\s*:\s*0\b/.test(normalized)) {
    return false;
  }
  if (/needs?\s+embedding\s*:\s*0\b/.test(normalized)) {
    return false;
  }
  if (/\b0\s+(?:docs?|documents?|chunks?)\s+(?:pending|need(?:ing)?\s+embedding)\b/.test(normalized)) {
    return false;
  }
  if (/\btotal:\s*0\s+files?\s+indexed\b/.test(normalized)) {
    return false;
  }
  // In qmd 2.9+, `Pending: N need embedding` is omitted entirely when needsEmbedding === 0.
  if (
    /\btotal:\s*[1-9]\d*\s+files?\s+indexed\b/.test(normalized)
    && /\bvectors:\s*\d+\s+embedded\b/.test(normalized)
    && !/\bpending\b/.test(normalized)
  ) {
    return false;
  }
  return true;
}

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[qmd-reindex] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    printHelp();
    return;
  }

  const log = (message) => {
    if (!options.quiet) {
      process.stdout.write(`[qmd-reindex] ${message}\n`);
    }
  };

  const qmdBin = resolveQmdBin(options.qmdBin);
  const updateArgs = buildQmdArgs(
    options.pull ? ['update', '--pull'] : ['update'],
    options.indexName,
  );
  const embedArgs = buildQmdArgs(
    [
      'embed',
      '--max-docs-per-batch',
      String(options.maxDocsPerBatch),
      '--max-batch-mb',
      String(options.maxBatchMb),
    ],
    options.indexName,
  );

  if (options.dryRun) {
    log(`dry-run lockDir=${options.lockDir} nice=${options.nice} embed=${options.embed}`);
    log(`step 1: ${qmdBin} ${updateArgs.join(' ')}`);
    if (options.embed) {
      log(`step 2 (if pending or --force-embed): ${qmdBin} ${embedArgs.join(' ')}`);
    } else {
      log('step 2: skipped (lex / BM25-only mode; pass --embed to run vector embedding)');
    }
    return;
  }

  const lock = acquireSingleFlightLock(options.lockDir, options.staleMs, log);
  if (!lock.acquired) {
    log(`skipping: another reindex is already running (${lock.reason})`);
    return;
  }

  let activeChild = null;
  let terminatingSignal = null;
  let killEscalationTimer = null;

  const clearEscalationTimer = () => {
    if (killEscalationTimer) {
      clearTimeout(killEscalationTimer);
      killEscalationTimer = null;
    }
  };

  const forwardTerminationToChild = (child, signal) => {
    try {
      child.kill(signal);
    } catch {
      return;
    }
    clearEscalationTimer();
    killEscalationTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Child already exited.
      }
    }, CHILD_KILL_ESCALATION_MS);
    killEscalationTimer.unref?.();
  };

  // Hold the single-flight lock until any in-flight `qmd` subprocess actually exits so a
  // second trigger can never spawn a concurrent `qmd embed` while the first is winding down.
  const handleTerminationSignal = (signal) => {
    if (terminatingSignal) {
      if (activeChild) {
        try {
          activeChild.kill('SIGKILL');
        } catch {
          // Ignore already-exited child.
        }
      }
      return;
    }
    terminatingSignal = signal;
    log(`received ${signal}; waiting for active qmd process to exit before releasing lock`);
    if (activeChild) {
      forwardTerminationToChild(activeChild, signal);
    }
  };

  process.on('SIGINT', handleTerminationSignal);
  process.on('SIGTERM', handleTerminationSignal);

  const runManagedQmd = (args, runOptions) => {
    if (terminatingSignal) {
      return Promise.resolve({ code: 1, signal: terminatingSignal, stdout: '', stderr: '' });
    }
    return runCommand(qmdBin, args, {
      ...runOptions,
      onSpawn: (child) => {
        activeChild = child;
        if (terminatingSignal) {
          forwardTerminationToChild(child, terminatingSignal);
        }
      },
      onExit: (child) => {
        if (activeChild === child) {
          activeChild = null;
        }
        clearEscalationTimer();
      },
    });
  };

  try {
    const startedAt = Date.now();
    log(`running: ${qmdBin} ${updateArgs.join(' ')}`);
    const updateResult = await runManagedQmd(updateArgs, {
      nice: options.nice,
      quiet: options.quiet,
      streamOutput: true,
    });
    if (terminatingSignal) {
      process.exitCode = terminatingSignal === 'SIGINT' ? 130 : 143;
      return;
    }
    if (updateResult.code !== 0) {
      throw new Error(`qmd update exited with code ${updateResult.code}${updateResult.signal ? ` (signal ${updateResult.signal})` : ''}`);
    }

    if (options.embed) {
      let shouldRunEmbed = options.forceEmbed;
      if (!shouldRunEmbed) {
        const statusArgs = buildQmdArgs(['status'], options.indexName);
        const statusResult = await runManagedQmd(statusArgs, {
          nice: options.nice,
          quiet: true,
          streamOutput: false,
        });
        if (terminatingSignal) {
          process.exitCode = terminatingSignal === 'SIGINT' ? 130 : 143;
          return;
        }
        shouldRunEmbed = statusResult.code !== 0
          ? true
          : hasPendingEmbeddingsFromStatus(statusResult.stdout);
      }

      if (shouldRunEmbed) {
        log(`running: ${qmdBin} ${embedArgs.join(' ')}`);
        const embedResult = await runManagedQmd(embedArgs, {
          nice: options.nice,
          quiet: options.quiet,
          streamOutput: true,
        });
        if (terminatingSignal) {
          process.exitCode = terminatingSignal === 'SIGINT' ? 130 : 143;
          return;
        }
        if (embedResult.code !== 0) {
          throw new Error(`qmd embed exited with code ${embedResult.code}${embedResult.signal ? ` (signal ${embedResult.signal})` : ''}`);
        }
      } else {
        log('skipping qmd embed: status reports 0 pending embeddings');
      }
    }

    log(`done in ${Date.now() - startedAt}ms`);
  } catch (error) {
    if (terminatingSignal) {
      process.exitCode = terminatingSignal === 'SIGINT' ? 130 : 143;
    } else {
      process.stderr.write(`[qmd-reindex] FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  } finally {
    clearEscalationTimer();
    process.off('SIGINT', handleTerminationSignal);
    process.off('SIGTERM', handleTerminationSignal);
    lock.release();
  }
}

await main();
