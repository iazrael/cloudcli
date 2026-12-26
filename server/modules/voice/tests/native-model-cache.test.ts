import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { installModel, verifyModel } from '../sherpa-asr/model-cache.js';
import { files, modelRevision } from '../sherpa-asr/model-manifest.js';
import { installedNativeDirectory } from '../sherpa-asr/worker-host.js';
import { LocalAsrService } from '../sherpa-asr/local-asr.service.js';

async function sandbox(t: { after: (fn: () => Promise<void>) => unknown }) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cloudcli-voice-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('disabled model discovery performs no downloads or file creation', async (t) => {
  const root = await sandbox(t);
  const cache = path.join(root, 'uncreated');
  const asr = new LocalAsrService(cache);
  const st = await asr.status();
  assert.ok(['disabled', 'unsupported'].includes(st.status));
  assert.equal(st.bytes, 0);
  await assert.rejects(readFile(path.join(cache, 'enabled')));
  await assert.rejects(
    asr.open(
      'turn',
      () => {},
      () => {},
    ),
    /not-ready/,
  );
});

test('missing import cannot replace an existing cache; path cannot substitute a link', async (t) => {
  const root = await sandbox(t);
  const dest = path.join(root, modelRevision),
    incoming = path.join(root, 'import', modelRevision);
  await mkdir(dest);
  await writeFile(path.join(dest, 'untouched'), 'previous');
  await mkdir(incoming, { recursive: true });
  await symlink(path.join(dest, 'untouched'), path.join(incoming, files[0][0]));
  await assert.rejects(
    installModel(root, true, new AbortController().signal, () => {}),
    /invalid-model/,
  );
  assert.equal(await readFile(path.join(dest, 'untouched'), 'utf8'), 'previous');
  await assert.rejects(verifyModel(incoming), /invalid-model/);
});

test('offline import refuses redirected directories', async (t) => {
  const root = await sandbox(t);
  await mkdir(path.join(root, 'import'));
  await mkdir(path.join(root, 'other'));
  await symlink(path.join(root, 'other'), path.join(root, 'import', modelRevision));
  await assert.rejects(
    installModel(root, true, new AbortController().signal, () => {}),
    /unsafe-cache/,
  );
});

test('unsigned redirects never fetch attacker-selected or non-TLS hosts', async (t) => {
  const root = await sandbox(t);
  const fetches: string[] = [];
  const mockGet = async (url: URL) => {
    fetches.push(url.href);
    return new Response(null, { status: 302, headers: { location: 'http://localhost/untrusted' } });
  };
  await assert.rejects(
    installModel(root, false, new AbortController().signal, () => {}, mockGet),
    /model-origin/,
  );
  assert.equal(fetches.length, 1);
  assert.equal(new URL(fetches[0]).hostname, 'huggingface.co');
});

test('wrong digest/size leaves no promoted model', async (t) => {
  const root = await sandbox(t);
  const mockGet = async () => new Response(Uint8Array.of(1, 2));
  await assert.rejects(
    installModel(root, false, new AbortController().signal, () => {}, mockGet),
    /invalid-model/,
  );
  await assert.rejects(verifyModel(path.join(root, modelRevision)));
});

test('native binary is found beside its owning package even in a non-hoisted install', async (t) => {
  const root = await sandbox(t);
  const wrapper = path.join(root, 'node_modules', 'sherpa-onnx-node');
  const binary = path.join(
    wrapper,
    'node_modules',
    'sherpa-onnx-' + (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch,
  );
  await mkdir(binary, { recursive: true });
  await writeFile(path.join(wrapper, 'package.json'), '{"name":"sherpa-onnx-node"}');
  await writeFile(path.join(binary, 'package.json'), '{}');
  assert.equal(installedNativeDirectory(path.join(root, 'entry.js')), binary);
});
