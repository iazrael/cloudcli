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
    const started = Date.now();
    const deadline = started + timeoutMs;
    let nextProgress = started + 5000;
    let lastFailure = null;
    log(`waiting for the server at ${healthUrl}${expectedCommit ? ` (commit ${expectedCommit})` : ''}`);
    let healthyChecks = 0;
    let otherCommit = null;
    let versionMismatch = null;
    while (Date.now() < deadline) {
      const { answer, failure } = await readHealth(healthUrl);
      lastFailure = failure ?? (answer ? null : 'Empty health response');
      const expected = answer && (!expectedCommit || answer.commit === expectedCommit) && (!expectedVersion || answer.version === expectedVersion);
      versionMismatch = answer && expectedVersion && answer.version !== expectedVersion
        ? `Running version ${answer.version ?? 'unknown'} instead of ${expectedVersion}.` : null;
      otherCommit = answer && !expected ? answer.commit ?? 'an unknown build' : null;
      healthyChecks = expected ? healthyChecks + 1 : 0;
      if (healthyChecks >= VERIFY_HEALTHY_CHECKS) return null;
      const now = Date.now();
      if (now >= nextProgress) {
        log(`正在等待服务就绪，已等待 ${Math.floor((now - started) / 1000)} 秒，连续校验 ${healthyChecks}/${VERIFY_HEALTHY_CHECKS}`);
        nextProgress = now + 5000;
      }
      await sleep(healthyChecks ? Math.min(verifyInterval, 500) : verifyInterval);
    }
    if (versionMismatch) return versionMismatch;
    if (otherCommit) return `The server restarted on ${otherCommit} instead of ${expectedCommit}.`;
    const reason = lastFailure ?? `Only ${healthyChecks}/${VERIFY_HEALTHY_CHECKS} consecutive matching checks`;
    return `The server was not healthy within ${timeoutMs}ms after the restart. Last check: ${reason}`;
  }

  async function readHealth(url) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        await response.body?.cancel();
        return { failure: `HTTP ${response.status}` };
      }
      return { answer: await response.json() };
    } catch (error) {
      return { failure: error.cause?.code ?? error.code ?? error.name };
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
