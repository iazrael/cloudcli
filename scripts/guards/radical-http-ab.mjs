// Compare clean builds previously validated by radical-pack-ab.py. No real account, provider or network beyond loopback.
// Usage: node radical-http-ab.mjs [--expected-base <sha>] BASE_CHECKOUT CANDIDATE_CHECKOUT NEW_REPORT.json
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const self = fileURLToPath(import.meta.url);
const sha = (value) => createHash('sha256').update(value).digest('hex');
const quantile = (values, percentile) => values.slice().sort((left, right) => left - right)[Math.ceil(values.length * percentile) - 1];
const ensureDir = async (dirPath) => { await mkdir(dirPath, { recursive: true }); return dirPath; };
const fixtureDate = '2026-01-01T00:00:00.000Z';
const historyUrl = (id, offset) => '/api/providers/sessions/' + id + '-0/messages?limit=20&offset=' + offset;
const scenarios = [
  ['short-30', historyUrl('short', 0)], ['long-latest', historyUrl('long', 0)],
  ['long-boundary', historyUrl('long', 1195)], ['long-oldest-page', historyUrl('long', 6000)],
  ['sidebar-20', '/api/projects/sidebar/sessions?limit=20&offset=0'],
  ['sidebar-200', '/api/projects/sidebar/sessions?limit=200&offset=20'],
  ['empty-bots', '/api/bots'], ['capabilities', '/api/providers/capabilities'],
];

async function seed(repo, scratch) {
  const { initializeDatabase, getConnection, sessionsDb, closeConnection } =
    await import(pathToFileURL(path.join(repo, 'dist-server/server/modules/database/index.js')));
  await initializeDatabase();
  try {
    for (const [group, sizes] of [['short', [30]], ['long', Array(6).fill(1200)]]) {
      for (const [segment, size] of sizes.entries()) {
        const id = group + '-' + segment;
        const appId = group + '-0';
        const file = path.join(scratch, id + '.jsonl');
        await writeFile(file, Array.from({ length: size }, (_, index) => {
          const role = index % 2 ? 'assistant' : 'user';
          return JSON.stringify({
            type: role, uuid: id + '-' + index, parentUuid: index ? id + '-' + (index - 1) : null,
            timestamp: fixtureDate, sessionId: id, cwd: '/fixture',
            message: { role, content: [{ type: 'text', text: 'fixture ' + index }] },
          });
        }).join('\n') + '\n');
        if (segment) sessionsDb.assignProviderSessionId(appId, id);
        sessionsDb.createSession(id, 'claude', '/fixture', 'Fixture', fixtureDate, fixtureDate, file);
        if (segment < sizes.length - 1) assert.ok(sessionsDb.clearProviderSessionContext(appId));
      }
    }
    const db = getConnection();
    db.prepare('UPDATE superseded_provider_sessions SET created_at=?').run(fixtureDate);
    const workspace = path.join(scratch, 'side');
    db.prepare('INSERT INTO projects(project_id,project_path) VALUES (?,?)').run('sidebar', workspace);
    const addSession = db.prepare('INSERT INTO sessions(session_id,provider,project_path,custom_name,created_at,updated_at) VALUES (?,?,?,?,?,?)');
    db.transaction(() => {
      for (let index = 0; index < 520; index++) {
        const id = 's' + String(index).padStart(3, '0');
        const timestamp = new Date(1700000000000 + index * 1000).toISOString();
        addSession.run(id, 'claude', workspace, id, timestamp, timestamp);
      }
    })();
  } finally {
    closeConnection();
  }
}

// Preserve pairing and the adjacent AB/BA pair; do not treat 800 requests as 800 independent runs.
function speedupInterval(baseSamples, candidateSamples, targetQuantile) {
  let seedValue = 19231;
  const nextRandom = () => {
    seedValue = (Math.imul(1664525, seedValue) + 1013904223) >>> 0;
    return seedValue / 4294967296;
  };
  const ratios = [];
  for (let iteration = 0; iteration < 1200; iteration++) {
    const resampledBase = [];
    const resampledCandidate = [];
    while (resampledBase.length < baseSamples.length) {
      const pairIndex = 2 * Math.floor(nextRandom() * (baseSamples.length / 2));
      resampledBase.push(baseSamples[pairIndex], baseSamples[pairIndex + 1]);
      resampledCandidate.push(candidateSamples[pairIndex], candidateSamples[pairIndex + 1]);
    }
    ratios.push(quantile(resampledBase, targetQuantile) / quantile(resampledCandidate, targetQuantile));
  }
  return [quantile(ratios, 0.025), quantile(ratios, 0.975)];
}

async function stop({ runner, ended }) {
  if (runner.exitCode === null && !runner.signalCode) runner.kill('SIGTERM');
  const killTimer = setTimeout(() => runner.kill('SIGKILL'), 4000);
  try {
    await ended;
  } finally {
    clearTimeout(killTimer);
  }
}

async function runAandB(base, candidate, report, { selfTest = false, expectedBase = null } = {}) {
  assert.notEqual(process.platform, 'win32', 'radical-http-ab.mjs requires a POSIX host');
  const ids = selfTest ? [] : await Promise.all([base, candidate].map(async (repo) => {
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    const id = git('rev-parse', 'HEAD');
    const build = JSON.parse(await readFile(path.join(repo, 'dist/build-info.json')));
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(build.commit, id);
    assert.equal(build.dirty, false);
    return id;
  }));
  if (!selfTest) {
    if (expectedBase) assert.equal(ids[0], expectedBase, 'base checkout SHA does not match --expected-base');
    assert.notEqual(ids[0], ids[1]);
  }
  const tmp = await mkdtemp(path.join(tmpdir(), 'cloudcli-http-pair-'));
  const handles = [];
  try {
    const bin = await ensureDir(path.join(tmp, 'bin'));
    await symlink(process.execPath, path.join(bin, 'node'));
    const envFor = (home) => ({
      PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter),
      HOME: home, USERPROFILE: home, CI: 'true',
      HOST: '127.0.0.1', SERVER_PORT: '0', NODE_ENV: 'production', GIT_CONFIG_NOSYSTEM: '1',
      DATABASE_PATH: path.join(home, 'auth.db'), CLOUDCLI_DATA_DIR: home, CLOUDCLI_SYNC_MANAGED_MCP: 'false',
      XDG_CACHE_HOME: path.join(home, 'cache'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
    });
    const seeded = await ensureDir(path.join(tmp, 'seed'));
    execFileSync(process.execPath, [self, '--seed', base, tmp], { cwd: tmp, env: envFor(seeded), timeout: 90000 });
    const preload = path.join(tmp, 'rss.mjs');
    await writeFile(preload, "import {writeFileSync} from 'node:fs'; process.on('exit',()=>writeFileSync(process.env.GUARD_RSS, String(process.resourceUsage().maxRSS)));");
    for (const [sideIndex, repo] of [base, candidate].entries()) {
      const home = await ensureDir(path.join(tmp, 'side-' + sideIndex));
      await copyFile(path.join(seeded, 'auth.db'), path.join(home, 'auth.db'));
      const entry = JSON.parse(await readFile(path.join(repo, 'package.json'))).bin.cloudcli;
      const rssFile = path.join(home, 'rss.kib');
      const runner = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(repo, entry), '--port', '0'],
        { cwd: home, env: { ...envFor(home), GUARD_RSS: rssFile }, stdio: ['ignore', 'pipe', 'pipe'] });
      const ended = once(runner, 'close').catch(() => {});
      const handle = { runner, ended, rssFile };
      handles.push(handle);
      let stdout = '';
      let stderr = '';
      runner.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-32768); });
      runner.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2048); });
      const startedAt = Date.now();
      for (;;) {
        const port = stdout.match(/Server listening on bound port (\d+)/)?.[1];
        if (port) {
          handle.url = 'http://127.0.0.1:' + port;
          break;
        }
        assert(runner.exitCode === null && !runner.signalCode && Date.now() - startedAt < 45000, 'isolated CLI failed to bind: ' + stderr);
        await wait(30);
      }
      const reg = await fetch(handle.url + '/api/auth/register', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ username: 'bench', password: randomBytes(16).toString('hex') }),
      });
      assert(reg.ok, 'registration ' + reg.status);
      handle.token = (await reg.json()).token;
      assert(handle.token);
    }
    const pairedBlocks = selfTest ? 1 : 100;
    const hashes = {};
    const samples = [[], []];
    for (let round = selfTest ? 0 : -5; round < pairedBlocks; round++) {
      for (const sideIndex of (round % 2 === 0 ? [0, 1] : [1, 0])) {
        const handle = handles[sideIndex];
        const row = {};
        for (const [label, route] of scenarios) {
          const startedAt = performance.now();
          const res = await fetch(handle.url + route, { headers: { authorization: 'Bearer ' + handle.token }, signal: AbortSignal.timeout(30000) });
          const raw = await res.text();
          row[label] = performance.now() - startedAt;
          assert.equal(res.status, 200, label + ': ' + raw.slice(0, 140));
          const obj = JSON.parse(raw);
          if (label.startsWith('long') || label.startsWith('short')) {
            assert.equal(obj.data.total, label === 'short-30' ? 30 : 7205);
            assert.equal(obj.data.messages.length, 20);
          } else if (label.startsWith('sidebar')) {
            assert.equal(obj.sessionMeta.total, 520);
            assert.equal(obj.sessions.length, Number(label.split('-')[1]));
          } else if (label === 'capabilities') {
            assert(Array.isArray(obj.data.providers) && obj.data.providers.length > 0, 'capabilities missing providers');
          }
          const digest = sha(raw);
          hashes[label] ??= digest;
          assert.equal(digest, hashes[label], label + ' response differs within/between revisions');
        }
        if (round >= 0) samples[sideIndex].push(row);
      }
    }
    for (const handle of handles) {
      await stop(handle);
    }
    const maxRssKb = await Promise.all(handles.map(async (handle) => {
      assert.notEqual(handle.runner.signalCode, 'SIGKILL', 'CLI did not exit within 4s after SIGTERM (killed with SIGKILL)');
      return Number(await readFile(handle.rssFile, 'utf8'));
    }));
    assert(maxRssKb.every((value) => Number.isFinite(value) && value > 0), 'missing child RSS');
    if (selfTest) {
      console.log('HARNESS SELF-TEST ONLY: verified A/A HTTP contracts on ' + scenarios.length + ' routes; no performance report produced.');
      return;
    }
    const metrics = {};
    for (const name of [...scenarios.map(([label]) => label), 'fixed-mix']) {
      const values = samples.map((side) => side.map((row) => (
        name === 'fixed-mix' ? Object.values(row).reduce((sum, elapsed) => sum + elapsed, 0) : row[name]
      )));
      const [baseStats, candidateStats] = values.map((series) => ({ p50: quantile(series, 0.5), p95: quantile(series, 0.95) }));
      metrics[name] = {
        baseMs: baseStats, candidateMs: candidateStats,
        p50Speedup: baseStats.p50 / candidateStats.p50, p95Speedup: baseStats.p95 / candidateStats.p95,
        p50Speedup95CI: speedupInterval(values[0], values[1], 0.5),
        p95Speedup95CI: speedupInterval(values[0], values[1], 0.95),
      };
    }
    const info = {
      base: ids[0], candidate: ids[1], machine: cpus()[0].model, os: process.platform + ' ' + release(), node: process.version,
      harnessSHA256: sha(await readFile(self)), contractDigests: hashes, workload: scenarios, loopbackAuthenticated: true,
      warmupPerSide: 5, pairedBlocks, order: 'AB,BA alternating; full response consumed', processPeakCliRssKiB: maxRssKb,
      scope: 'warm authenticated single-user HTTP, equal count per listed scenario; not browser UI, cold start, agent generation or model inference',
      fixedMix2x: metrics['fixed-mix'].p50Speedup95CI[0] >= 2 && metrics['fixed-mix'].p95Speedup95CI[0] >= 2,
      repeatableP95Slowdowns: scenarios.map(([label]) => label).filter((label) => metrics[label].p95Speedup95CI[1] < 1 / 1.05),
      metrics, samples,
    };
    await writeFile(report, JSON.stringify(info, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    await Promise.all(handles.map(stop));
    await rm(tmp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args[0] === '--seed') {
  await seed(args[1], args[2]);
} else if (args[0] === '--self-test') {
  assert.equal(args.length, 2);
  const repo = path.resolve(args[1]);
  await runAandB(repo, repo, null, { selfTest: true });
} else {
  let expectedBase = null;
  const positional = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--expected-base') {
      expectedBase = args[++index];
      assert.ok(expectedBase, '--expected-base requires a commit SHA');
    } else {
      positional.push(args[index]);
    }
  }
  assert.equal(positional.length, 3, 'usage: node radical-http-ab.mjs [--expected-base <sha>] BASE CANDIDATE NEW_REPORT');
  const [baseRepo, candidateRepo, reportPath] = positional.map((entry) => path.resolve(entry));
  await runAandB(baseRepo, candidateRepo, reportPath, { expectedBase });
}
