import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

// Fork the production supervisor and bundled updater with a disposable npm prefix.
// Both HTTP servers and the npm executable are local test doubles.
const app = findApplicationRoot(getModuleDirectory(import.meta.url));
const serverCode = `
import fs from 'node:fs';
import http from 'node:http';
const home = process.env.HOME;
const root = home + '/lib/node_modules/@azrael/cloudcli';
const { version } = JSON.parse(fs.readFileSync(root + '/package.json'));
fs.appendFileSync(home + '/boots', version + '\\n');
if (version === '2.0.0' && process.env.BAD_BOOT) process.exit(1);
http.createServer((req, res) => res.end(JSON.stringify({ version, commit: version })))
  .listen(+process.env.SERVER_PORT, '127.0.0.1', () => {
    if (!fs.existsSync(home + '/state')) {
      fs.writeFileSync(home + '/state', '{}');
      process.send({ updateArgs: ['--root', root, '--app', 'cloudcli', '--mode', 'npm',
        '--strategy', 'npm-global', '--version', '2.0.0', '--state', home + '/state', '--log', home + '/log'] });
    }
  });
`;

for (const badBoot of [false, true]) {
  test(`CLI hands off npm upgrade and ${badBoot ? 'restores a crashed release' : 'keeps the verified version'}`, {
    skip: process.platform === 'win32', timeout: 30000,
  }, async (context) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-handoff-'));
    const root = path.join(home, 'lib/node_modules/@azrael/cloudcli');
    const cli = 'dist-server/server/modules/cli/cli.js';
    function write(file: string, data: string) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { mode: 0o755 });
    }
    for (const [dir, version] of [[root, '1.0.0'], [path.join(home, 'new'), '2.0.0']]) {
      write(path.join(dir, 'package.json'), JSON.stringify({
        type: 'module', name: '@azrael/cloudcli', version, bin: { cloudcli: cli },
      }));
      write(path.join(dir, 'dist-server/server/index.js'), serverCode);
      write(path.join(dir, 'dist/build-info.json'), JSON.stringify({ commit: version }));
      write(path.join(dir, 'dist/index.html'), '');
      write(path.join(dir, cli), '');
      write(path.join(dir, 'node_modules/better-sqlite3/index.js'), 'module.exports = class { close() {} }');
      write(path.join(dir, 'node_modules/node-pty/index.js'), '');
      for (const file of ['scripts/self-update.mjs', 'scripts/update', 'shared/processLock.js', 'shared/networkHosts.js', 'shared/updatePackage.js']) {
        fs.cpSync(path.join(app, file), path.join(dir, file), { recursive: true });
      }
    }
    write(path.join(root, '.env'), 'HOST=127.0.0.1');
    write(path.join(home, 'npm'), `#!/bin/sh
exec "${process.execPath}" -e 'const fs=require("fs"); if(!process.argv.includes("@azrael/cloudcli@2.0.0")) process.exit(2); fs.cpSync(process.env.HOME+"/new", "node_modules/@azrael/cloudcli", { recursive:true })' -- "$@"
`);
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = (probe.address() as AddressInfo).port;
    probe.close();
    const entry = path.join(home, 'supervisor.mjs');
    write(entry, `import { superviseGlobalInstall } from '${new URL('../update-supervisor.ts', import.meta.url).href}';
      superviseGlobalInstall(${JSON.stringify(root)});`);
    const worker = spawn(process.execPath, ['--import', 'tsx', entry], {
      cwd: app, stdio: 'inherit', env: {
        HOME: home, PATH: home, HOST: '127.0.0.1', SERVER_PORT: String(port),
        SELF_UPDATE_VERIFY_INTERVAL_MS: '40', SELF_UPDATE_VERIFY_TIMEOUT_MS: '3500',
        BAD_BOOT: badBoot ? '1' : '',
      },
    });
    context.after(async () => {
      if (worker.exitCode === null && worker.signalCode === null) {
        worker.kill('SIGTERM');
        await once(worker, 'close');
      }
      fs.rmSync(home, { recursive: true, force: true });
    });
    const read = (name: string) => fs.existsSync(path.join(home, name)) ? fs.readFileSync(path.join(home, name), 'utf8') : '';
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && worker.exitCode === null) {
      if (JSON.parse(read('state') || '{}').finishedAt && !fs.existsSync(path.join(home, 'update.lock'))) break;
      await delay(50);
    }
    assert.equal(JSON.parse(read('state') || '{}').state, badBoot ? 'failed' : 'succeeded', read('log'));
    assert.equal(read('boots'), badBoot ? '1.0.0\n2.0.0\n1.0.0\n' : '1.0.0\n2.0.0\n', read('log'));
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal((await health.json() as { version: string }).version, badBoot ? '1.0.0' : '2.0.0');
    assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'HOST=127.0.0.1');
    assert.equal(fs.existsSync(root + '.previous'), false);
  });
}
