import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const stageScript = new URL('./prepare-desktop-app.js', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url)));

test('desktop stage copies owned modules, not hoisted developer/installer helpers', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-desktop-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = path.join(root, 'scripts/release/prepare-desktop-app.js');
  await mkdir(path.dirname(script), { recursive: true });
  await cp(stageScript, script);
  await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
  // temp can be hoisted by electron-winstaller on a developer machine, but
  // it is not a shell dependency. A missing optional must remain optional.
  for (const dir of ['electron', 'dist', 'public', 'node_modules/ws', 'node_modules/temp', 'node_modules/electron']) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  await writeFile(path.join(root, 'node_modules/electron/package.json'), '{"version":"1.0.0"}');
  const stage = path.join(root, '.desktop-build/desktop-app');
  const installed = () => readdir(path.join(stage, 'node_modules'));
  await run(process.execPath, [script]);
  assert.deepEqual(await installed(), ['ws']);
  assert.deepEqual(JSON.parse(await readFile(path.join(stage, 'package.json'))).optionalDependencies, {});

  await mkdir(path.join(root, 'node_modules/sherpa-onnx-node'));
  await run(process.execPath, [script]);
  assert.deepEqual((await installed()).sort(), ['sherpa-onnx-node', 'ws']);
  assert.deepEqual(JSON.parse(await readFile(path.join(stage, 'package.json'))).optionalDependencies, {
    'sherpa-onnx-node': manifest.optionalDependencies['sherpa-onnx-node'],
  });
});
