// From the checkout being measured: node_modules/.bin/tsx --tsconfig server/tsconfig.json scripts/perf/bots-files-http.mjs
// Generated workspaces only. Both revisions must use this same driver, parameters, lockfile, and runtime.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import express from 'express';

const root = mkdtempSync(path.join(tmpdir(), 'cloudcli-slim-perf-'));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, WORKSPACES_ROOT: root, WORKSPACES_ROOTS: root,
  DATABASE_PATH: path.join(root, 'auth.db'), CLOUDCLI_CONFIG_DIR: root,
});
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLOUDCLI_BOT_QMD_') || key.startsWith('CLOUDCLI_BOT_EMBEDDING_')) delete process.env[key];
}
const { initializeDatabase, getConnection, projectsDb, botsDb, userDb, closeConnection } =
  await import('../../server/modules/database/index.ts');
let server;
try {
  await initializeDatabase();
  const { botsRoutes } = await import('../../server/modules/bots/bots.routes.ts');
  const { fileTreeRoutes } = await import('../../server/modules/file-tree/index.ts');
  const user = userDb.createUser('fixture-user', 'not-used');
  const db = getConnection();
  const session = db.prepare('INSERT INTO sessions(session_id, bot_id, project_path, isArchived, custom_name) VALUES(?, ?, ?, ?, ?)');
  const job = db.prepare(`INSERT INTO scheduled_jobs(id, user_id, name, project_path, bot_id, prompt, cron_expression, timezone, enabled, next_run_at)
    VALUES(?, ?, 'fixture', ?, ?, ?, '* * * * *', 'UTC', ?, CURRENT_TIMESTAMP)`);
  const botCount = Number(process.env.BENCH_BOTS ?? 24);
  const perBot = Number(process.env.BENCH_SESSIONS ?? 150);
  const fileCount = Number(process.env.BENCH_FILES ?? 24000);
  const sampleCount = Number(process.env.BENCH_SAMPLES ?? 45);
  const warmups = 15;
  const projectRoot = path.join(root, 'files');
  mkdirSync(projectRoot);
  const { project } = projectsDb.createProjectPath(projectRoot, 'files');
  const folders = Array.from({length:32}, (_, n) => path.join(projectRoot, 'src' + n));
  for (const folder of folders) mkdirSync(folder);
  for (let n = 0; n < fileCount; n++) {
    const stem = ['client','client-view','component-client','helper'][(n >>> 5) % 4];
    closeSync(openSync(path.join(folders[n % folders.length], stem + n + '.ts'), 'w'));
  }
  db.transaction(() => {
    for (let n = 0; n < botCount; n++) {
      const projectPath = path.join(root, 'bot' + n);
      mkdirSync(projectPath);
      const id = 'bot-' + n;
      botsDb.create({ botId:id, projectPath, slug:id, name:id });
      for (let j = 0; j < perBot; j++) session.run(id + '-' + j, id, projectPath, Number(j % 4 === 0), 'chat '.repeat(20));
      for (let j = 0; j < 10; j++) job.run(id + '-' + j, user.id, projectPath, id, 'prompt '.repeat(100), j % 2);
    }
  })();
  const app = express().use((req, _res, next) => { req.user = {id:user.id}; next(); });
  server = app.use('/api/bots', botsRoutes).use('/api/file-tree', fileTreeRoutes).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const search = '/api/file-tree/projects/' + project.project_id + '/files/search?limit=20&type=file&q=';
  const routes = {bots:'/api/bots', empty:search, broad:search+'client', sparse:search+'helper111' };
  const result = {};
  for (const [name, url] of Object.entries(routes)) {
    const times = []; let output;
    for (let n = -warmups; n < sampleCount; n++) {
      const start = performance.now();
      const response = await fetch(base + url);
      const payload = await response.json();
      assert.equal(response.status, 200, JSON.stringify(payload));
      if (n >= 0) times.push(performance.now() - start);
      output = name === 'bots' ? payload.data.bots.map(({botId, scheduledJobCount, enabledScheduledJobCount,
        activeSessionCount, latestSessionId, workspaceSyncError}) => {
        assert.equal(workspaceSyncError, undefined);
        return [botId, scheduledJobCount, enabledScheduledJobCount, activeSessionCount, latestSessionId];
      }) : [payload.truncated, payload.indexIncomplete, ...payload.results.map(r => r.relativePath)];
    }
    times.sort((a,b) => a-b);
    result[name] = {p50:times[Math.floor(times.length * .5)], p95:times[Math.ceil(times.length * .95)-1],
      resultHash:createHash('sha256').update(JSON.stringify(output)).digest('hex')};
  }
  console.log('HTTP_BENCH ' + JSON.stringify({node:process.version, os:process.platform, arch:process.arch,
    botCount, perBot, fileCount, warmups, sampleCount, result}));
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  closeConnection(); rmSync(root, {recursive:true, force:true});
}
