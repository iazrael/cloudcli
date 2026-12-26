import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

export function createCommands({
  defaultCommandCwd, childEnvironment, logFd, log, formatError, signalInterruptMessage,
  activeCommandAborters, interrupted, commandTimeout,
}) {
  function mergeCommandEnv(extraEnvironment = {}) {
    const merged = { ...childEnvironment };
    for (const [key, value] of Object.entries(extraEnvironment)) {
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
    return merged;
  }

  // Runs a direct executable without a shell in its own POSIX process group so
  // timeouts kill grandchildren cleanly and paths with spaces need no escaping.
  function execCommand(command, args, { cwd = defaultCommandCwd, env = {} } = {}) {
    const label = `${command} ${args.join(' ')}`;
    log(`$ ${label}`);
    return runChildProcess(
      () => spawn(command, args, {
        cwd: fs.existsSync(cwd) ? cwd : defaultCommandCwd,
        env: mergeCommandEnv(env),
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        detached: process.platform !== 'win32',
      }),
      label,
    );
  }

  // npm, pnpm, and pm2 are .cmd shims on Windows, which only a shell can launch.
  // On timeout or termination signal the whole process group dies so grandchildren never outlive the job.
  function runShell(commandLine, { cwd = defaultCommandCwd, env = {} } = {}) {
    log(`$ ${commandLine}`);
    return runChildProcess(
      () => spawn(commandLine, {
        cwd: fs.existsSync(cwd) ? cwd : defaultCommandCwd,
        env: mergeCommandEnv(env),
        stdio: ['ignore', logFd, logFd],
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
      }),
      commandLine,
    );
  }

  function captureCommand(command, args, { cwd = defaultCommandCwd, env = {} } = {}) {
    const label = `${command} ${args.join(' ')}`;
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
      || (process.platform === 'win32' && ['npm', 'pnpm', 'pm2'].includes(command));
    return runChildProcess(
      () => spawn(command, args, {
        cwd: fs.existsSync(cwd) ? cwd : defaultCommandCwd,
        env: mergeCommandEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: useShell,
        windowsHide: true,
        detached: process.platform !== 'win32',
      }),
      label,
      { captureOutput: true },
    );
  }

  function runChildProcess(createChild, label, { captureOutput = false } = {}) {
    if (interrupted()) {
      return Promise.reject(new Error(signalInterruptMessage(interrupted(), label)));
    }
    return new Promise((resolve, reject) => {
      const child = createChild();
      const stdoutChunks = [];
      const stderrChunks = [];
      if (captureOutput) {
        child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
      }

      let settled = false;
      let timedOut = false;
      let abortedSignal = null;

      const terminateChild = (reason) => {
        killProcessTree(child.pid);
        try {
          child.kill('SIGKILL');
        } catch (error) {
          const code = error && typeof error === 'object' ? error.code : null;
          if (code !== 'ESRCH') {
            log(`Could not stop child process (${reason}): ${code ?? formatError(error)}`);
          }
        }
      };

      const abortFromSignal = (signal) => {
        if (settled) return;
        abortedSignal = signal;
        log(`Stopping active command due to ${signal}: ${label}`);
        terminateChild(signal);
      };
      activeCommandAborters.add(abortFromSignal);

      const timer = setTimeout(() => {
        timedOut = true;
        log(`TIMEOUT after ${formatDuration(commandTimeout)}: ${label}`);
        terminateChild('timeout');
      }, commandTimeout);

      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeCommandAborters.delete(abortFromSignal);
        if (error) reject(error);
        else resolve(value);
      };

      child.on('error', (error) => {
        if (abortedSignal) {
          finish(new Error(signalInterruptMessage(abortedSignal, label)));
          return;
        }
        if (timedOut) {
          finish(new Error(`${label} timed out after ${formatDuration(commandTimeout)}`));
          return;
        }
        finish(error);
      });

      child.on('close', (code, signal) => {
        if (abortedSignal) {
          finish(new Error(signalInterruptMessage(abortedSignal, label)));
          return;
        }
        if (timedOut) {
          finish(new Error(`${label} timed out after ${formatDuration(commandTimeout)}`));
          return;
        }
        const stderr = captureOutput ? Buffer.concat(stderrChunks).toString('utf8').trim() : '';
        if (code !== 0) {
          finish(new Error(`${label} exited with code ${code}${signal ? ` (signal ${signal})` : ''}${stderr ? `: ${stderr}` : ''}`));
          return;
        }
        finish(null, captureOutput ? Buffer.concat(stdoutChunks).toString('utf8').trim() : undefined);
      });
    });
  }

  function formatDuration(milliseconds) {
    return milliseconds >= 60000 ? `${Math.round(milliseconds / 60000)}m` : `${milliseconds}ms`;
  }

  function killProcessTree(pid) {
    if (!pid) return;
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      if (result.error) log(`taskkill failed: ${result.error.message}`);
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      log(`process-group kill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { execCommand, runShell, captureCommand };
}
