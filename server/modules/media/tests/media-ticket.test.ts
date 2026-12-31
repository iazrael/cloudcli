import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import express from 'express';
import jwt from 'jsonwebtoken';

import { createMediaTicketService } from '@/modules/media/media-ticket.service.js';
import { createMediaRouter } from '@/modules/media/media.routes.js';

async function fixture(run: (base: string, state: { now: number; active: boolean; readable: boolean; version: number; openFailed?: boolean; authExpiresAt?: number }) => Promise<void>) {
  const state = { now: 1_800_000_000, active: true, readable: true, version: 1, openFailed: false, authExpiresAt: undefined as number | undefined };
  const service = createMediaTicketService({
    secret: 'test-only-media-secret',
    now: () => state.now,
    userExists: () => state.active,
    resolveMedia: async (source) => {
      if (!state.readable || (source.kind !== 'asset' && source.path.includes('missing'))) {
        throw Object.assign(new Error('missing'), { statusCode: 404 });
      }
      return { source, contentType: source.kind === 'asset' && source.filename.endsWith('.svg') ? 'image/svg+xml' : 'image/png', etag: `"v${state.version}"`, size: 3 };
    },
    openMedia: async (_file, range) => {
      if (state.openFailed) throw Object.assign(new Error('changed'), { statusCode: 409 });
      // 模拟真实 openMedia 的区间语义：闭区间切片，缺省端补全为头/尾。
      const all = Buffer.from('PNG');
      const start = range?.start ?? 0;
      const end = range?.end ?? all.length - 1;
      return Readable.from([all.subarray(start, end + 1)]);
    },
  });
  const routers = createMediaRouter(service, (req, res, next) => {
    if (req.header('authorization') !== 'Bearer test-login') { res.sendStatus(401); return; }
    Object.assign(req, { user: { id: 'user-1' }, authExpiresAt: state.authExpiresAt ?? state.now + 400 });
    next();
  });
  const app = express();
  app.use(express.json());
  app.use('/api/media', routers.signed);
  // Signed bytes precede API key validation; issuing a ticket still requires it.
  app.use('/api', (req, res, next) => {
    if (req.header('x-api-key') !== 'test-key') { res.sendStatus(401); return; }
    next();
  });
  app.use('/api/media', routers.signing);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, state); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

async function readBatch(response: Response) {
  return await response.json() as { files: Array<{ url: string; expiresAt: number; status?: number }> };
}

async function issue(base: string, files: unknown = [{ id: 'a', kind: 'asset', filename: 'a.png' }]) {
  return fetch(`${base}/api/media/signed-urls`, {
    method: 'POST', headers: { authorization: 'Bearer test-login', 'x-api-key': 'test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ files }),
  });
}

test('authenticated batch issues direct image URLs; bytes need no login or API key and never refresh auth', async () => {
  await fixture(async (base, state) => {
    const response = await issue(base);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { files: [image] } = await readBatch(response);
    assert.equal(image.expiresAt, (state.now + 400) * 1000);
    const bytes = await fetch(base + image.url);
    assert.equal(bytes.status, 200);
    assert.equal(await bytes.text(), 'PNG');
    assert.equal(bytes.headers.get('content-type'), 'image/png');
    assert.equal(bytes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(bytes.headers.get('x-refreshed-token'), null);
    assert.equal(bytes.headers.get('cache-control'), 'private, max-age=600');
  });
});

test('same source signs the same URL within a window and the window ticket passes read validation', async () => {
  await fixture(async (base, state) => {
    // Infinity 让登录令牌不截短，签发寿命由签发窗口决定（窗口起点 iat，寿命两个窗口）。
    state.authExpiresAt = Number.POSITIVE_INFINITY;
    const request = [{ id: 'a', kind: 'asset', filename: 'a.png' }];
    const { files: [first] } = await readBatch(await issue(base, request));
    // 1_800_000_000 正好是一个窗口起点：iat = now，exp = now + 两个窗口。
    assert.equal(first.expiresAt, (1_800_000_000 + 1_200) * 1000);
    const { files: [again] } = await readBatch(await issue(base, request));
    assert.equal(again.url, first.url);
    state.now += 300;
    const { files: [sameWindow] } = await readBatch(await issue(base, request));
    assert.equal(sameWindow.url, first.url);
    // 窗口内签出的 URL 字节可读取，跨窗口后 URL 变化且新票据同样可读。
    const bytes = await fetch(base + sameWindow.url);
    assert.equal(bytes.status, 200);
    state.now += 300;
    const { files: [nextWindow] } = await readBatch(await issue(base, request));
    assert.notEqual(nextWindow.url, sameWindow.url);
    assert.equal((await fetch(base + nextWindow.url)).status, 200);
  });
});

test('signing requires both API key and login and rejects malformed, duplicate and oversized batches', async () => {
  await fixture(async (base) => {
    assert.equal((await fetch(`${base}/api/media/signed-urls`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/media/signed-urls`, { method: 'POST', headers: { 'x-api-key': 'test-key' } })).status, 401);
    for (const files of [[], [{ id: 'x', kind: 'project', path: 'a.png' }], Array.from({ length: 51 }, (_, i) => ({ id: String(i), kind: 'asset', filename: 'a.png' })), [{ id: 'x', kind: 'asset', filename: 'a.png' }, { id: 'x', kind: 'asset', filename: 'b.png' }]]) {
      assert.equal((await issue(base, files)).status, 400);
    }
  });
});

test('one missing image does not reject the rest of a batch', async () => {
  await fixture(async (base) => {
    const response = await issue(base, [{ id: 'bad', kind: 'project', projectId: 'p', path: 'missing.png' }, { id: 'good', kind: 'asset', filename: 'a.png' }]);
    const { files } = await readBatch(response);
    assert.equal(files[0].status, 404);
    assert.ok(files[1].url);
  });
});

test('tampering, login tokens, expired tickets and deleted users cannot read even with matching ETag', async () => {
  await fixture(async (base, state) => {
    const { files: [image] } = await readBatch(await issue(base));
    const parsed = new URL(base + image.url);
    const ticket = parsed.searchParams.get('ticket')!;
    const [header, payload, signature] = ticket.split('.');
    const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), source: { kind: 'asset', filename: 'secret.png' } })).toString('base64url');
    parsed.searchParams.set('ticket', `${header}.${changed}.${signature}`);
    assert.equal((await fetch(parsed)).status, 403);
    parsed.searchParams.set('ticket', jwt.sign({ userId: 'user-1' }, 'test-only-media-secret'));
    assert.equal((await fetch(parsed)).status, 403);
    state.active = false;
    assert.equal((await fetch(base + image.url, { headers: { 'cache-control': 'max-age=0', 'if-none-match': '"v1"' } })).status, 403);
    state.active = true;
    state.now += 400;
    const expired = await fetch(base + image.url, { headers: { 'cache-control': 'max-age=0', 'if-none-match': '"v1"' } });
    assert.equal(expired.status, 403);
    assert.equal(expired.headers.get('cache-control'), 'no-store');
  });
});

test('each read rechecks permission, and mutable image ETags update after a file changes', async () => {
  await fixture(async (base, state) => {
    const { files: [image] } = await readBatch(await issue(base));
    assert.equal((await fetch(base + image.url, { headers: { 'cache-control': 'max-age=0', 'if-none-match': '"v1"' } })).status, 304);
    state.version = 2;
    const changed = await fetch(base + image.url, { headers: { 'cache-control': 'max-age=0', 'if-none-match': '"v1"' } });
    assert.equal(changed.status, 200);
    assert.equal(changed.headers.get('etag'), '"v2"');
    state.readable = false;
    assert.equal((await fetch(base + image.url, { headers: { 'cache-control': 'max-age=0', 'if-none-match': '"v2"' } })).status, 404);
  });
});

test('SVG direct navigation is sandboxed and scripts cannot run in the application origin', async () => {
  await fixture(async (base) => {
    const { files: [image] } = await readBatch(await issue(base, [{ id: 'svg', kind: 'asset', filename: 'a.svg' }]));
    const response = await fetch(base + image.url);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.match(response.headers.get('content-security-policy')!, /sandbox/);
    assert.match(response.headers.get('content-security-policy')!, /default-src 'none'/);
  });
});

test('single-range requests stream partial bytes; unsatisfiable ranges get 416 and junk falls back to 200', async () => {
  await fixture(async (base) => {
    const { files: [image] } = await readBatch(await issue(base));
    const fetchRange = (range: string, extra: Record<string, string> = {}) =>
      fetch(base + image.url, { headers: { range, ...extra } });
    const middle = await fetchRange('bytes=1-2');
    assert.equal(middle.status, 206);
    assert.equal(await middle.text(), 'NG');
    assert.equal(middle.headers.get('content-range'), 'bytes 1-2/3');
    assert.equal(middle.headers.get('content-length'), '2');
    assert.equal(middle.headers.get('accept-ranges'), 'bytes');
    const tail = await fetchRange('bytes=-2');
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('content-range'), 'bytes 1-2/3');
    const openEnded = await fetchRange('bytes=0-');
    assert.equal(openEnded.status, 206);
    assert.equal(openEnded.headers.get('content-range'), 'bytes 0-2/3');
    assert.equal(await openEnded.text(), 'PNG');
    const beyond = await fetchRange('bytes=5-');
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers.get('content-range'), 'bytes */3');
    const malformed = await fetchRange('bytes=abc');
    assert.equal(malformed.status, 200);
    assert.equal(await malformed.text(), 'PNG');
    const multiRange = await fetchRange('bytes=0-1,2');
    assert.equal(multiRange.status, 200);
    assert.equal(await multiRange.text(), 'PNG');
  });
});

test('If-Range with a changed ETag ignores the range so clients never splice mismatched bytes', async () => {
  await fixture(async (base, state) => {
    const { files: [image] } = await readBatch(await issue(base));
    const matched = await fetch(base + image.url, { headers: { range: 'bytes=1-2', 'if-range': '"v1"' } });
    assert.equal(matched.status, 206);
    assert.equal(await matched.text(), 'NG');
    state.version = 2;
    const stale = await fetch(base + image.url, { headers: { range: 'bytes=1-2', 'if-range': '"v1"' } });
    assert.equal(stale.status, 200);
    assert.equal(await stale.text(), 'PNG');
    assert.equal(stale.headers.get('etag'), '"v2"');
    const fresh = await fetch(base + image.url, { headers: { range: 'bytes=1-2', 'if-range': '"v2"' } });
    assert.equal(fresh.status, 206);
  });
});

test('download tickets bind the file version, force attachment and cannot be used for preview', async () => {
  await fixture(async (base, state) => {
    const source = { id: 'd', kind: 'project', projectId: 'p', path: '/repo/记录.png' };
    const sign = (headers: Record<string, string>) => fetch(base + '/api/media/download-url', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ file: source }),
    });
    assert.equal((await sign({})).status, 401);
    const result = await sign({ authorization: 'Bearer test-login', 'x-api-key': 'test-key' });
    assert.equal(result.status, 200);
    const { url } = await result.json() as { url: string };
    const bytes = await fetch(base + url, { headers: { Range: 'bytes=1-' } });
    assert.equal(bytes.status, 206);
    assert.match(bytes.headers.get('content-disposition')!, /attachment;.*filename\*=UTF-8''%E8%AE%B0%E5%BD%95.png/i);
    assert.equal(bytes.headers.get('cache-control'), 'no-store, no-transform');
    assert.equal(await bytes.text(), 'NG');
    assert.equal((await fetch(base + url.replace('/download?', '/signed?'))).status, 403);
    const { files: [preview] } = await readBatch(await issue(base, [source]));
    assert.equal((await fetch(base + preview.url.replace('/signed?', '/download?'))).status, 403);
    state.openFailed = true;
    const conflict = await fetch(base + url);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.headers.has('content-disposition'), false);
    state.openFailed = false;
    state.version++;
    assert.equal((await fetch(base + url)).status, 403);
  });
});

test('attachment downloads restore matching original names and reject path components', async () => {
  await fixture(async base => {
    const sign = (name: string) => fetch(base + '/api/media/download-url', {
      method: 'POST', headers: { authorization: 'Bearer test-login', 'x-api-key': 'test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ file: { id: 'a', kind: 'asset', filename: 'stored-__.png' }, name }),
    });
    assert.equal((await sign('../x')).status, 400);
    const { url } = await (await sign('记录.png')).json() as { url: string };
    assert.match((await fetch(base + url)).headers.get('content-disposition')!, /%E8%AE%B0%E5%BD%95.png/i);
    const renamed = await (await sign('记录.html')).json() as { url: string };
    assert.match((await fetch(base + renamed.url)).headers.get('content-disposition')!, /stored-__.png/);
  });
});

test('aborted client requests close FileHandle streams and skip opening files after disconnect', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-media-abort-'));
  const sampleFile = path.join(temp, 'clip.mp4');
  await writeFile(sampleFile, '0123456789');

  let openCalls = 0;
  let delayResolve: (() => Promise<void>) | null = null;
  let delayOpen: (() => Promise<void>) | null = null;
  const opened: { handle: FileHandle | null; stream: Readable | null; closed: Promise<unknown> | null } = {
    handle: null,
    stream: null,
    closed: null,
  };

  const service = createMediaTicketService({
    secret: 'test-only-media-secret',
    now: () => 1_800_000_000,
    userExists: () => true,
    resolveMedia: async (source) => {
      if (delayResolve) await delayResolve();
      return { source, contentType: 'video/mp4', etag: '"v1"', size: 10 };
    },
    openMedia: async (_file, range) => {
      openCalls += 1;
      const handle = await open(sampleFile, 'r');
      opened.handle = handle;
      if (delayOpen) await delayOpen();
      const stream = handle.createReadStream(range);
      opened.stream = stream;
      opened.closed = once(stream, 'close');
      return stream;
    },
  });
  const routers = createMediaRouter(service, (req, _res, next) => {
    Object.assign(req, { user: { id: 'user-1' }, authExpiresAt: 1_800_000_400 });
    next();
  });
  const app = express();
  app.use(express.json());
  app.use('/api/media', routers.signed);
  app.use('/api/media', routers.signing);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const originalConsoleError = console.error;
  const loggedErrors: unknown[][] = [];
  console.error = (...args: unknown[]) => { loggedErrors.push(args); };

  try {
    const { files: [video] } = await readBatch(await fetch(`${base}/api/media/signed-urls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ id: 'v', kind: 'asset', filename: 'clip.mp4' }] }),
    }));

    // 1. Client disconnects while file.open() is in flight: FileHandle stream must be destroyed and closed.
    let releaseOpen!: () => void;
    const openEntered = new Promise<void>((resolve) => {
      delayOpen = async () => {
        resolve();
        await new Promise<void>((done) => { releaseOpen = done; });
      };
    });
    const abortDuringOpen = new AbortController();
    const abortedOpenFetch = fetch(base + video.url, {
      headers: { range: 'bytes=0-4' },
      signal: abortDuringOpen.signal,
    }).catch(() => undefined);
    await openEntered;
    abortDuringOpen.abort();
    await abortedOpenFetch;
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseOpen();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(opened.stream);
    assert.ok(opened.closed);
    await opened.closed;
    assert.equal(opened.stream.destroyed, true);
    assert.equal(opened.handle!.fd, -1);

    // 2. Client disconnects during resolveMedia(): file.open() must not be called at all.
    delayOpen = null;
    const callsBeforeResolveAbort = openCalls;
    let releaseResolve!: () => void;
    const resolveEntered = new Promise<void>((resolve) => {
      delayResolve = async () => {
        resolve();
        await new Promise<void>((done) => { releaseResolve = done; });
      };
    });
    const abortDuringResolve = new AbortController();
    const abortedResolveFetch = fetch(base + video.url, { signal: abortDuringResolve.signal }).catch(() => undefined);
    await resolveEntered;
    abortDuringResolve.abort();
    await abortedResolveFetch;
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseResolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(openCalls, callsBeforeResolveAbort);

    assert.equal(loggedErrors.length, 0);
  } finally {
    console.error = originalConsoleError;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(temp, { recursive: true, force: true });
  }
});
