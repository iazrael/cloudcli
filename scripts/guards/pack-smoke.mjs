/** Install and exercise the built npm tarball as an isolated POSIX consumer. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { cpus, homedir, hostname, release, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

assert.notEqual(process.platform, 'win32', 'the tarball consumer gate requires POSIX executables');
const { values } = parseArgs({ options: { repo: { type: 'string' }, report: { type: 'string' } } });
const root = values.repo ? path.resolve(values.repo) : fileURLToPath(new URL('../../', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const tmp = await mkdtemp(path.join(tmpdir(), 'cloudcli-pack-'));
const home = path.join(tmp, 'home'), consumer = path.join(tmp, 'consumer');
const clean = {
  PATH: process.env.PATH, HOME: home, USERPROFILE: home, CI: 'true', HUSKY: '0',
  TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: '1', npm_config_userconfig: '/dev/null', ELECTRON_SKIP_BINARY_DOWNLOAD: '1', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1'
};
const installEnv = { ...clean, npm_config_cache: process.env.npm_config_cache || path.join(tmp, 'npm-cache') };
const runtime = {
  ...clean, PATH: path.join(tmp, 'bin') + ':/usr/bin:/bin', HOST: '127.0.0.1', SERVER_PORT: '0', NODE_ENV: 'production',
  DATABASE_PATH: path.join(home, 'data', 'auth.db'), CLOUDCLI_DATA_DIR: path.join(home, 'data'),
  npm_config_offline: 'true', CLOUDCLI_SYNC_MANAGED_MCP: 'false',
  XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'share'), XDG_CACHE_HOME: path.join(home, 'cache')
};
const json = async f => JSON.parse(await readFile(f, 'utf8'));
const npm = (args, cwd, inherit = false) => execFileSync('npm', args, {
  cwd, env: installEnv,
  timeout: 480000, maxBuffer: 16 << 20, ...(inherit ? { stdio: 'inherit' } : { encoding: 'utf8' })
});
const req = (base, route, opts) => fetch(base + route, { redirect: 'error', signal: AbortSignal.timeout(8000), ...opts });

async function withServer(check) {
  const child = spawn(path.join(consumer, 'node_modules/.bin/cloudcli'), ['--port', '0'],
    { cwd: consumer, env: runtime, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', error;
  child.stdout.on('data', v => { stdout = (stdout + v).slice(-65536); });
  child.stderr.on('data', v => { stderr = (stderr + v).slice(-65536); });
  child.on('error', e => { error = e; });
  const closed = once(child, 'close').catch(() => { });
  try {
    const deadline = Date.now() + 45000;
    let port;
    while (!port) {
      if (error || child.exitCode !== null || child.signalCode || Date.now() > deadline)
        throw new Error('packaged CLI did not bind: ' + (error || child.exitCode) + '\n' + stderr.slice(-2500));
      port = Number(stdout.match(/Server listening on bound port (\d+)/)?.[1]);
      if (!port) await delay(40);
    }
    assert(port > 0 && port <= 65535);
    await check('http://127.0.0.1:' + port);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await closed; } finally { clearTimeout(timer); }
  }
}

async function socket(base, token) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws?token=' + encodeURIComponent(token));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('authenticated WebSocket timed out')), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('authenticated WebSocket rejected')); };
    });
  } finally { ws.close(); }
}

try {
  await Promise.all([mkdir(home), mkdir(consumer), mkdir(path.join(tmp, 'bin')), mkdir(path.join(tmp, 'npm-cache'))]);
  // The smoke instance must not discover the operator's installed provider CLIs or process manager.
  await symlink(process.execPath, path.join(tmp, 'bin/node'));
  const pkg = await json(path.join(root, 'package.json'));
  assert.equal(pkg.name, '@azrael/cloudcli');
  const lock = await json(path.join(root, 'package-lock.json'));
  let sha;
  if (values.report) {
    assert.ok(values.repo, 'pass --repo <checkout> with --report to avoid building over the main working tree');
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    assert.equal(git('status', '--porcelain'), '', 'use a clean disposable checkout for evidence');
    sha = git('rev-parse', 'HEAD');
    // dist/build-info.json only identifies the frontend. Never attest an already
    // existing backend directory: run the repository's full clean/promote build.
    npm(['run', 'build'], root, true);
    assert.equal(git('rev-parse', 'HEAD'), sha, 'checkout changed during build');
    const build = await json(path.join(root, 'dist/build-info.json'));
    assert.equal(build.commit, sha, 'rebuild at the revision being measured');
    assert.equal(build.dirty, false, 'clean builds only for A/B evidence');
    assert.equal(git('status', '--porcelain'), '', 'working tree changed during build');
  }
  const [tar] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', tmp], root));
  assert.equal(tar.name, pkg.name);
  const paths = new Set(tar.files.map(f => f.path));
  for (const file of paths) {
    assert(!/(?:^|\/)(?:\.env|auth\.db|im\.db|node_modules|\.git|\.dev-runtime)(?:$|\/)/.test(file), 'unexpected private/runtime artifact: ' + file);
  }
  for (const file of [pkg.bin.cloudcli, 'dist/index.html', 'dist-server/server/index.js'])
    assert(paths.has(file), 'missing in consumer tarball: ' + file);
  // A read-only transcript reader is the only Cursor adapter shipped to consumers.
  const cursorDir = 'dist-server/server/modules/providers/list/cursor/';
  assert.deepEqual([...paths].filter(file => file.startsWith(cursorDir) && file.endsWith('.js')).sort(),
    ['cursor-data-root.js', 'cursor-sessions.provider.js'].map(name => cursorDir + name));
  assert(![...paths].some(file => /(?:^|\/)icons\/cursor(?:-white)?\.svg$/.test(file)), 'removed Cursor branding must not be shipped');
  // Re-root the existing lock at the consumer. npm installs the real tarball with
  // its own integrity; its transitives must still match the reviewed versions.
  const archive = 'file:../' + tar.filename;
  const app = {
    name: 'cloudcli-guard-fixture', version: '0.0.0', private: true,
    dependencies: { [pkg.name]: archive }, overrides: pkg.overrides, allowScripts: { ...pkg.allowScripts, [pkg.name + '@' + pkg.version]: true }
  };
  const { devDependencies: _dev, ...entry } = lock.packages[''];
  lock.name = app.name; lock.version = app.version;
  lock.packages[''] = { name: app.name, version: app.version, dependencies: app.dependencies };
  lock.packages['node_modules/' + pkg.name] = { ...entry, resolved: archive, integrity: tar.integrity };
  await Promise.all([writeFile(path.join(consumer, 'package.json'), JSON.stringify(app)),
  writeFile(path.join(consumer, 'package-lock.json'), JSON.stringify(lock))]);
  npm(['ci', '--omit=dev', '--no-fund', '--no-audit'], consumer, true);
  const fixtureBytes = await readFile(new URL('./fixture.pack.json', import.meta.url));
  const fixture = JSON.parse(fixtureBytes);
  const credentials = { username: fixture.username, password: randomBytes(18).toString('hex') };
  const post = (base, route) => req(base, route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) });
  const contract = {};
  await withServer(async base => {
    const index = await req(base, '/');
    assert.equal(contract.homeStatus = index.status, 200);
    const html = await index.text();
    const assets = Array.from(html.matchAll(/(?:src|href)="((?:\.\/|\/)?assets\/[^"<>]+\.(?:css|js))"/g), m => m[1]);
    assert(assets.some(a => a.endsWith('.js')), 'missing built JS entry');
    for (const asset of assets) {
      const response = await req(base, '/' + asset.replace(/^(\.\/|\/)/, ''));
      assert.equal(response.status, 200); assert.match(response.headers.get('content-type') || '', /javascript|css/);
      await response.body?.cancel();
    }
    assert.equal(contract.freshNeedsSetup = (await (await req(base, '/api/auth/status')).json()).needsSetup, true);
    assert.equal(contract.anonymousStatus = (await req(base, fixture.protectedRoute)).status, 401);
    const registration = await post(base, '/api/auth/register');
    assert(registration.ok); contract.registrationStatus = registration.status;
    const { token } = await registration.json(); assert(token);
    const self = await req(base, fixture.protectedRoute, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(self.status, 200);
    contract.userFields = Object.keys(await self.json()).sort();
    const authHeaders = { authorization: 'Bearer ' + token };
    const caps = await req(base, '/api/providers/capabilities', { headers: authHeaders });
    assert.equal(caps.status, 200);
    assert.deepEqual((await caps.json()).data.providers.map(row => row.provider).sort(),
      ['antigravity', 'claude', 'codex', 'opencode', 'zcode']);
    const retired = await req(base, '/api/providers/cursor/cli', { headers: authHeaders });
    assert.equal(retired.status, 410);
    assert.equal((await retired.json()).error.code, 'PROVIDER_RETIRED');
    await socket(base, token); contract.websocket = 'accepted';
  });
  await withServer(async base => {
    assert.equal(contract.restartedNeedsSetup = (await (await req(base, '/api/auth/status')).json()).needsSetup, false);
    const login = await post(base, '/api/auth/login'); assert(login.ok, 'credential did not survive process restart');
    contract.restartedLoginStatus = login.status;
  });
  if (values.report) {
    const harness = digest(await readFile(fileURLToPath(import.meta.url)));
    const report = { schema: 1, sha, env: { machine: digest(hostname() + ':' + cpus()[0].model), os: process.platform + '-' + release(),
      node: process.version + '-' + process.arch, browser: 'node-fetch-and-websocket', mode: 'npm-tgz-cold-restart',
      seed: fixture.case, fixtureManifestSHA256: digest(fixtureBytes), harnessSHA256: harness },
      failures: [], unexpectedSkips: [], contracts: { 'published-cli': digest(JSON.stringify(contract)) },
      metrics: { 'npm-unpacked.bytes': tar.unpackedSize }, observations: { contract, archiveBytes: tar.size, packageFiles: tar.entryCount } };
    await writeFile(values.report, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify({
    package: tar.name, version: tar.version, files: tar.entryCount,
    archiveBytes: tar.size, unpackedBytes: tar.unpackedSize, isolatedCliStarts: 2, result: 'PASS'
  }));
} finally { await rm(tmp, { recursive: true, force: true }); }
