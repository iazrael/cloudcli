import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { installModel, parseMacSystemProxy, verifyModel } from '../sherpa-asr/model-cache.js';
import { defaultModel, findModel, files, modelId, modelRevision } from '../sherpa-asr/model-manifest.js';
import { installedNativeDirectory } from '../sherpa-asr/worker-host.js';
import { LocalAsrService } from '../sherpa-asr/local-asr.service.js';

// Legacy import/cache layout tests pin the original Zipformer explicitly; the internal default is now X-ASR 480ms.
const originalSpec = findModel(modelId)!;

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
    installModel(root, true, new AbortController().signal, () => {}, undefined, originalSpec),
    /invalid-model/,
  );
  assert.equal(await readFile(path.join(dest, 'untouched'), 'utf8'), 'previous');
  await assert.rejects(verifyModel(incoming, originalSpec), /invalid-model/);
});

test('offline import refuses redirected directories', async (t) => {
  const root = await sandbox(t);
  await mkdir(path.join(root, 'import'));
  await mkdir(path.join(root, 'other'));
  await symlink(path.join(root, 'other'), path.join(root, 'import', modelRevision));
  await assert.rejects(
    installModel(root, true, new AbortController().signal, () => {}, undefined, originalSpec),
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
    installModel(root, false, new AbortController().signal, () => {}, mockGet, originalSpec),
    /model-origin/,
  );
  assert.equal(fetches.length, 1);
  assert.equal(new URL(fetches[0]).hostname, 'huggingface.co');
});

test('wrong digest/size leaves no promoted model', async (t) => {
  const root = await sandbox(t);
  const mockGet = async () => new Response(Uint8Array.of(1, 2));
  await assert.rejects(
    installModel(root, false, new AbortController().signal, () => {}, mockGet, originalSpec),
    /invalid-model/,
  );
  await assert.rejects(verifyModel(path.join(root, modelRevision), originalSpec));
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

test('pinned archive installs only verified model members and unknown archive redirects fail closed', async (t) => {
  if (process.platform === 'win32') return t.skip('fixture requires the POSIX tar command');
  const { createHash } = await import('node:crypto');
  const { execFileSync } = await import('node:child_process');
  const { cacheName } = await import('../sherpa-asr/model-manifest.js');
  const root = await sandbox(t);
  const source = path.join(root, 'source');
  const archive = path.join(root, 'fixture.tar.bz2');
  await mkdir(path.join(source, 'test-fixture'), {recursive:true});
  const bytes = Buffer.from('small verified model file');
  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  await writeFile(path.join(source, 'test-fixture', 'tokens.txt'), bytes);
  await writeFile(path.join(source, 'test-fixture', 'ignored.txt'), 'not installed');
  execFileSync('/usr/bin/tar', ['-cjf',archive,'-C',source,'test-fixture']);
  const body = await readFile(archive);
  const spec = {
    id:'test-fixture', label:'fixture', revision:'v1',
    source:'https://github.com/example/model/releases/download/v1/model.tar.bz2',
    archive:{ bytes:body.length, digest:sha(body) },
    files:[['tokens.txt',bytes.length,sha(bytes)] as const],
  };
  const cache = path.join(root,'cached');
  const calls: string[] = [];
  let count = 0;
  await assert.rejects(installModel(cache,false,new AbortController().signal,()=>{},async()=>new Response(null,{status:302,headers:{location:'https://huggingface.co/untrusted'}}),spec), /model-origin/);
  await assert.rejects(installModel(cache,false,new AbortController().signal,()=>{},async()=>new Response(new Uint8Array(body.length)),spec), /invalid-model/);
  await installModel(cache,false,new AbortController().signal,n=>{count=n;},async (url)=>{
    calls.push(url.hostname);
    if (url.hostname==='github.com') return new Response(null,{status:302,headers:{location:'https://release-assets.githubusercontent.com/asset'}});
    return new Response(body);
  },spec);
  assert.deepEqual(calls,['github.com','release-assets.githubusercontent.com']);
  assert.equal(count,body.length);
  const dest = path.join(cache,cacheName(spec));
  await verifyModel(dest,spec);
  assert.deepEqual(await readFile(path.join(dest,'tokens.txt')),bytes);
  await assert.rejects(readFile(path.join(dest,'ignored.txt')));
  await assert.rejects(readFile(path.join(dest,'weights.tar.bz2')));
  await assert.rejects(readFile(path.join(cache, `.partial-${cacheName(spec)}.tar.bz2`)));
});

test('interrupted archive download resumes via Range 206 across retry and manual restart without losing bytes', async (t) => {
  if (process.platform === 'win32') return t.skip('fixture requires the POSIX tar command');
  const { createHash } = await import('node:crypto');
  const { execFileSync } = await import('node:child_process');
  const { cacheName } = await import('../sherpa-asr/model-manifest.js');
  const root = await sandbox(t);
  const source = path.join(root, 'source');
  const archive = path.join(root, 'fixture.tar.bz2');
  await mkdir(path.join(source, 'resume-fixture'), { recursive: true });
  const bytes = Buffer.alloc(1024, 0x61);
  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  await writeFile(path.join(source, 'resume-fixture', 'tokens.txt'), bytes);
  execFileSync('/usr/bin/tar', ['-cjf', archive, '-C', source, 'resume-fixture']);
  const body = await readFile(archive);
  const spec = {
    id: 'resume-fixture',
    label: 'resume-fixture',
    revision: 'v1',
    source: 'https://github.com/example/model/releases/download/v1/model.tar.bz2',
    archive: { bytes: body.length, digest: sha(body) },
    files: [['tokens.txt', bytes.length, sha(bytes)] as const],
  };
  const cache = path.join(root, 'cached');
  const partPath = path.join(cache, `.partial-${cacheName(spec)}.tar.bz2`);
  const split1 = Math.floor(body.length / 3);
  const split2 = Math.floor((body.length * 2) / 3);
  const seenRanges: (number | undefined)[] = [];

  // First run drops after split1, resumes, then fails with 503 so partial file must stay on disk.
  let call = 0;
  await assert.rejects(
    installModel(
      cache,
      false,
      new AbortController().signal,
      () => {},
      async (_url, _signal, rangeStart) => {
        seenRanges.push(rangeStart);
        call++;
        if (call === 1) {
          let pulled = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulled++ === 0) controller.enqueue(body.subarray(0, split1));
              else controller.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-length': String(body.length) } });
        }
        if (call === 2) {
          assert.equal(rangeStart, split1);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(body.subarray(split1, split2));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 206,
            headers: {
              'content-range': `bytes ${split1}-${body.length - 1}/${body.length}`,
              'content-length': String(body.length - split1),
            },
          });
        }
        return new Response(null, { status: 503 });
      },
      spec,
      { maxRetries: 2, retryDelayMs: 0 },
    ),
    /download-failed/,
  );
  assert.deepEqual(await readFile(partPath), body.subarray(0, split2));

  // A fast tar child can finish while the destination file is still opening.
  // Force that scheduling gap to cover the real subprocess/stream lifecycle.
  const fsPromises = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { setTimeout: delay } = await import('node:timers/promises');
  const originalOpen = fsPromises.open;
  let delayedOpenCount = 0;
  const openMock = t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    if (typeof args[0] === 'string' && path.basename(args[0]) === 'tokens.txt' && args[1] === 'wx') {
      delayedOpenCount++;
      await delay(100);
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    openMock.mock.restore();
    syncBuiltinESMExports();
  });

  // Second run must pick up from split2 and succeed, then remove the partial file.
  const progress: number[] = [];
  await installModel(
    cache,
    false,
    new AbortController().signal,
    (n) => progress.push(n),
    async (_url, _signal, rangeStart) => {
      seenRanges.push(rangeStart);
      assert.equal(rangeStart, split2);
      return new Response(body.subarray(split2), {
        status: 206,
        headers: {
          'content-range': `bytes ${split2}-${body.length - 1}/${body.length}`,
          'content-length': String(body.length - split2),
        },
      });
    },
    spec,
    { maxRetries: 1, retryDelayMs: 0 },
  );
  assert.equal(delayedOpenCount, 1);
  assert.deepEqual(seenRanges, [undefined, split1, split2, split2]);
  assert.equal(progress[0], split2);
  assert.equal(progress.at(-1), body.length);
  await verifyModel(path.join(cache, cacheName(spec)), spec);
  await assert.rejects(readFile(partPath));
});

test('download handles stall retry, 200 fallback when Range is ignored, and 416 restart', async (t) => {
  const { createHash } = await import('node:crypto');
  const { cacheName } = await import('../sherpa-asr/model-manifest.js');
  const root = await sandbox(t);
  const data = Buffer.from('0123456789abcdef');
  const sha = createHash('sha256').update(data).digest('hex');
  const spec = {
    id: 'multi-fixture',
    label: 'multi-fixture',
    revision: 'r1',
    source: 'https://huggingface.co/example/model',
    files: [['tokens.txt', data.length, sha] as const],
  };

  // Stall timeout aborts hung stream and retries with Range.
  let stallCalls = 0;
  const cache1 = path.join(root, 'stall');
  await installModel(
    cache1,
    false,
    new AbortController().signal,
    () => {},
    async (_url, signal, rangeStart) => {
      stallCalls++;
      if (stallCalls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(data.subarray(0, 6));
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-length': String(data.length) } });
      }
      assert.equal(rangeStart, 6);
      return new Response(data.subarray(6), {
        status: 206,
        headers: {
          'content-range': `bytes 6-${data.length - 1}/${data.length}`,
          'content-length': String(data.length - 6),
        },
      });
    },
    spec,
    { maxRetries: 2, retryDelayMs: 0, stallTimeoutMs: 40 },
  );
  assert.equal(stallCalls, 2);
  await verifyModel(path.join(cache1, cacheName(spec)), spec);

  // Pre-existing partial file + 416 triggers clean restart from 0.
  const cache2 = path.join(root, 'range-416');
  const partialDir2 = path.join(cache2, `.partial-${cacheName(spec)}`);
  await mkdir(partialDir2, { recursive: true });
  await writeFile(path.join(partialDir2, 'tokens.txt'), data.subarray(0, 8));
  const ranges2: (number | undefined)[] = [];
  await installModel(
    cache2,
    false,
    new AbortController().signal,
    () => {},
    async (_url, _signal, rangeStart) => {
      ranges2.push(rangeStart);
      if (rangeStart !== undefined) return new Response(null, { status: 416 });
      return new Response(data, { status: 200, headers: { 'content-length': String(data.length) } });
    },
    spec,
    { maxRetries: 1, retryDelayMs: 0 },
  );
  assert.deepEqual(ranges2, [8, undefined]);
  await verifyModel(path.join(cache2, cacheName(spec)), spec);

  // Server ignoring Range (returns 200) replaces the partial file instead of appending duplicates.
  const cache3 = path.join(root, 'range-ignored');
  const partialDir3 = path.join(cache3, `.partial-${cacheName(spec)}`);
  await mkdir(partialDir3, { recursive: true });
  await writeFile(path.join(partialDir3, 'tokens.txt'), data.subarray(0, 5));
  await installModel(
    cache3,
    false,
    new AbortController().signal,
    () => {},
    async () => new Response(data, { status: 200, headers: { 'content-length': String(data.length) } }),
    spec,
    { maxRetries: 1, retryDelayMs: 0 },
  );
  await verifyModel(path.join(cache3, cacheName(spec)), spec);

  // HTTP 404 fails immediately without retrying.
  let notFoundCalls = 0;
  await assert.rejects(
    installModel(
      path.join(root, 'not-found'),
      false,
      new AbortController().signal,
      () => {},
      async () => {
        notFoundCalls++;
        return new Response(null, { status: 404 });
      },
      spec,
      { maxRetries: 3, retryDelayMs: 0 },
    ),
    /download-failed/,
  );
  assert.equal(notFoundCalls, 1);

  // Symlink planted at the partial file path is rejected.
  const cache4 = path.join(root, 'symlink-partial');
  await mkdir(cache4, { recursive: true });
  const target = path.join(root, 'outside');
  await writeFile(target, 'secret');
  const archiveSpec = {
    ...spec,
    id: 'symlink-fixture',
    archive: { bytes: data.length, digest: sha },
  };
  await symlink(target, path.join(cache4, `.partial-${cacheName(archiveSpec)}.tar.bz2`));
  await assert.rejects(
    installModel(
      cache4,
      false,
      new AbortController().signal,
      () => {},
      async () => new Response(data),
      archiveSpec,
      { maxRetries: 0 },
    ),
    /unsafe-cache/,
  );
});

test('parseMacSystemProxy extracts enabled HTTP/HTTPS proxy and NO_PROXY entries', () => {
  const parsed = parseMacSystemProxy(`
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
    3 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 1080
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}
`);
  assert.deepEqual(parsed, {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    HTTP_PROXY: 'http://127.0.0.1:1080',
    NO_PROXY: '127.0.0.1,localhost,*.local',
  });
  assert.deepEqual(parseMacSystemProxy('<dictionary> { HTTPEnable : 0 HTTPSEnable : 0 }'), {});
  assert.deepEqual(
    parseMacSystemProxy('<dictionary> { HTTPSEnable : 1 HTTPSProxy : bad/host HTTPSPort : 1080 }'),
    {},
  );
});

test('publishes two opt-in pinned INT8 Paraformers after the existing models with independent import paths', async t => {
  const root = await sandbox(t);
  const status = await new LocalAsrService(root).status();
  const para = status.catalog.filter(x => x.modelId.includes('paraformer'));
  assert.equal(status.catalog[0].modelId, modelId);
  assert.equal(status.modelId, defaultModel.id);
  assert.equal(status.catalog.length, 6);
  assert.deepEqual(para.map(x => x.language), ['zh-en', 'zh-yue-en']);
  assert.equal(new Set(para.map(x => x.importDirectory)).size, 2);
  for (const m of para) {
    assert.match(m.source, /^https:\/\/huggingface\.co\/csukuangfj\//);
    assert.match(m.revision, /^[a-f0-9]{40}$/);
    assert.equal(m.cached, false);
    assert.equal(m.totalBytes, m.downloadBytes);
  }
});

test('raw pinned Vocos asset uses the same verified download/cache path without tar extraction', async t=>{
  const {createHash}=await import('node:crypto');
  const {cacheName}=await import('../sherpa-asr/model-manifest.js');
  const root=await sandbox(t), body=Buffer.from('fixed model bytes'), digest=createHash('sha256').update(body).digest('hex');
  const spec={id:'raw-fixture',label:'raw',revision:'1',source:'https://github.com/test/test/releases/download/model/raw.onnx',archive:{bytes:body.length,digest,raw:true as const},files:[['raw.onnx',body.length,digest]] as const};
  await installModel(root,false,new AbortController().signal,()=>{},async()=>new Response(body),spec);
  await verifyModel(path.join(root,cacheName(spec)),spec);
  assert.deepEqual(await readFile(path.join(root,cacheName(spec),'raw.onnx')),body);
});
