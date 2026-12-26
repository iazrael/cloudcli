import { fork, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/** The CLI keeps ownership of its terminal and restarts only its own server child.
 * While an update runs, a failed boot must leave the parent available for rollback. */
export function superviseGlobalInstall(appRoot: string): void {
  let server: ChildProcess | undefined;
  let runner: ChildProcess | undefined;
  let stopping = false;

  function start() {
    const child = fork(path.join(appRoot, 'dist-server/server/index.js'), [], {
      execArgv: [], env: { ...process.env, CLOUDCLI_CLI_PARENT: String(process.pid) },
    });
    server = child;
    child.on('error', (error) => console.error('CloudCLI server failed:', error));
    child.on('exit', (code) => {
      if (child !== server) return;
      server = undefined;
      if (!runner) process.exitCode = code ?? 1;
    });
    child.on('message', (message) => {
      if (stopping || runner || child !== server || !message || typeof message !== 'object'
        || !('updateArgs' in message) || !Array.isArray(message.updateArgs)
        || !message.updateArgs.every((arg) => typeof arg === 'string')) return;

      const worker = fork(path.join(appRoot, 'scripts/self-update.mjs'), ['run', ...message.updateArgs, '--supervised'], {
        cwd: os.tmpdir(), execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      runner = worker;
      worker.on('error', (error) => console.error('CloudCLI updater failed:', error));
      worker.on('close', () => {
        runner = undefined;
        if (stopping) server?.kill('SIGTERM');
        if (!server && !stopping) process.exitCode = 1;
      });
      worker.on('message', (action) => {
        if (action !== 'restart' || worker !== runner) return;
        const resume = () => {
          if (worker !== runner) return;
          start();
          if (worker.connected) worker.send('started');
        };
        const previous = server;
        if (!previous) return resume();
        const timer = setTimeout(() => previous.kill('SIGKILL'), 30000);
        previous.once('exit', () => {
          clearTimeout(timer);
          resume();
        });
        previous.kill('SIGTERM');
      });
    });
  }

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      stopping = true;
      // Give the worker a chance to restore a usable package before exiting.
      if (runner) runner.kill(signal);
      else server?.kill(signal);
    });
  }
  start();
}
