import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import os from 'node:os';
import { getConnectableHost } from '../../shared/networkHosts.js';

export function createServiceControl({ root, appName, childEnvironment, supervised, runShell, sleep, log, verifyTimeout, verifyInterval }) {
  const VERIFY_HEALTHY_CHECKS = 3;
  const STOP_ATTEMPTS = 3;
  // Returns null once the restarted server answers `/health` from the expected
  // build 3 times in a row, else why it does not. Without an expected commit
  // (legacy rollback), any 3 consecutive healthy answers count.
  async function findRestartProblem(expectedCommit, targetAppRoot = root, timeoutMs = verifyTimeout, expectedVersion = null) {
    const healthUrl = restartedServerHealthUrl(targetAppRoot);
    const deadline = Date.now() + timeoutMs;
    log(`waiting for the server at ${healthUrl}${expectedCommit ? ` (commit ${expectedCommit})` : ''}`);
    let healthyChecks = 0;
    let otherCommit = null;
    let versionMismatch = null;
    while (Date.now() < deadline) {
      const answer = await readHealth(healthUrl);
      const expected = answer && (!expectedCommit || answer.commit === expectedCommit) && (!expectedVersion || answer.version === expectedVersion);
      versionMismatch = answer && expectedVersion && answer.version !== expectedVersion
        ? `Running version ${answer.version ?? 'unknown'} instead of ${expectedVersion}.` : null;
      otherCommit = answer && !expected ? answer.commit ?? 'an unknown build' : null;
      healthyChecks = expected ? healthyChecks + 1 : 0;
      if (healthyChecks >= VERIFY_HEALTHY_CHECKS) return null;
      await sleep(verifyInterval);
    }
    if (versionMismatch) return versionMismatch;
    return otherCommit
      ? `The server restarted on ${otherCommit} instead of ${expectedCommit}.`
      : `The server was not healthy within ${timeoutMs}ms after the restart.`;
  }

  async function readHealth(url) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const body = await response.json();
      return response.ok ? body : null;
    } catch (error) {
      log(`Health check unavailable: ${error.code ?? error.name}`);
      return null;
    }
  }

  function restartedServerHealthUrl(targetAppRoot = root) {
    const ecosystemApp = supervised ? null : findEcosystemApp(targetAppRoot)?.app;
    const environment = {
      ...childEnvironment,
      ...ecosystemApp?.env_production,
      ...ecosystemApp?.env,
    };
    const host = getConnectableHost(environment.HOST);
    const port = environment.SERVER_PORT || environment.PORT || 3001;
    return `http://${host.includes(':') ? `[${host}]` : host}:${port}/health`;
  }

  async function stopServer(targetAppRoot = root) {
    const healthUrl = restartedServerHealthUrl(targetAppRoot);
    let problem = null;
    for (let attemptIndex = 0; attemptIndex < STOP_ATTEMPTS; attemptIndex += 1) {
      if (attemptIndex > 0) await sleep(verifyInterval);
      try {
        await runShell(`pm2 stop ${appName}`);
        if (!(await isAnswering(healthUrl))) return;
        problem = 'it still answers requests';
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
      log(`${appName} is not stopped: ${problem}`);
    }
    throw new Error(`Could not stop ${appName}: ${problem}.`);
  }

  async function isAnswering(url) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(5000) });
      return true;
    } catch (error) {
      return error instanceof Error && error.name === 'TimeoutError';
    }
  }

  function pm2RestartCommand(targetAppRoot = root) {
    const ecosystem = findEcosystemApp(targetAppRoot);
    return ecosystem
      ? `pm2 restart "${ecosystem.path}" --only ${appName} --update-env`
      : `pm2 restart ${appName}`;
  }

  function comparablePath(value) {
    return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  }

  function findEcosystemApp(targetAppRoot = root) {
    const pm2Home = childEnvironment.PM2_HOME || path.join(os.homedir(), '.pm2');
    const ecosystemPath = path.join(pm2Home, 'ecosystem.config.cjs');
    try {
      if (fs.existsSync(ecosystemPath)) {
        const require = createRequire(import.meta.url);
        delete require.cache[require.resolve(ecosystemPath)];
        const app = require(ecosystemPath)?.apps?.find((entry) => entry?.name === appName);
        if (app?.cwd && comparablePath(app.cwd) === comparablePath(targetAppRoot)) {
          return { path: ecosystemPath, app };
        }
      }
    } catch (error) {
      log(`ecosystem file unreadable, ignoring it: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }

  return { stopServer, pm2RestartCommand, findRestartProblem };
}
