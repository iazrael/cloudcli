import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createLocalProxyRouter, createPreviewListener, PreviewGrants } from '../index.js';

async function start(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}
async function close(server: http.Server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

function request(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
  body?: string,
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('isolated ticket to document, assets, API, form and redirects over real loopback HTTP', async (t) => {
  const origin = 'https://preview.test';
  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/asset') {
      res.setHeader('content-type', 'image/png');
      res.end(Buffer.from([0, 255, 127]));
      return;
    }
    if (req.url?.startsWith('/move')) {
      res.writeHead(302, {
        location:
          req.url === '/move'
            ? 'http://localhost:' +
              upPort +
              '/中文'
                .split('')
                .map((c) => encodeURI(c))
                .join('')
            : 'http://localhost:3030/private',
      });
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': 'app=1',
      'clear-site-data': '"*"',
      'service-worker-allowed': '/',
      refresh: '0;url=https://app.test',
      'content-security-policy': "default-src 'self'",
    });
    res.end(JSON.stringify({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }));
  });
  const upPort = await start(upstream);
  t.after(() => close(upstream));
  const reservation = http.createServer();
  const p = await start(reservation);
  await close(reservation);
  const grants = new PreviewGrants(origin, String(p), 'https://app.test');
  const listener = createPreviewListener(grants);
  const app = express();
  app.use((req, res, next) => {
    if (grants.isPreviewTraffic(req.headers)) res.sendStatus(403);
    else next();
  });
  app.get('/health', (_req, res) => {
    res.send('alive');
  });
  app.use(
    '/api/local-proxy',
    createLocalProxyRouter((req, res, next) => {
      if (req.headers.authorization !== 'Bearer fixture') {
        res.sendStatus(401);
        return;
      }
      Object.assign(req, { user: { id: 7 }, authExpiresAt: Math.floor(Date.now() / 1000) + 600 });
      next();
    }, grants),
  );
  const main = http.createServer(app);
  const mainPort = await start(main);
  t.after(() => close(main));
  const mint = (auth = true, target = 'http://localhost:' + upPort + '/%E8%AF%95?q=a%2Bb&q=2') =>
    request(
      mainPort,
      '/api/local-proxy/tickets',
      { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer fixture' } : {}) },
      'POST',
      JSON.stringify({ url: target }),
    );
  assert.equal((await mint()).status, 503);
  assert.equal(await listener.start(mainPort, 5173), true);
  t.after(() => listener.close());
  assert.equal((await mint(false)).status, 401);
  assert.equal((await request(mainPort, '/api/local-proxy/p/' + upPort + '/')).status, 404);
  assert.equal((await request(mainPort, '/health', { origin })).status, 403);
  assert.equal(
    (await request(mainPort, '/health', { host: 'preview.test', 'x-forwarded-host': 'app.test' })).status,
    403,
  );
  assert.equal(
    (
      await request(mainPort, '/health', { referer: 'https://app.test/api/local-proxy/p/1200/test' })
    ).body.toString(),
    'alive',
  );
  const url = new URL(JSON.parse((await mint()).body.toString()).data.previewUrl);
  assert.equal(url.origin, origin);
  const redeem = url.pathname + url.search;
  assert.equal(
    (await request(p, redeem, { host: 'app.test', 'x-forwarded-host': 'preview.test' })).status,
    421,
  );
  const pair = await Promise.all([
    request(p, redeem, { host: 'preview.test' }),
    request(p, redeem, { host: 'preview.test' }),
  ]);
  assert.deepEqual(pair.map((r) => r.status).sort(), [303, 401]);
  const exchange = pair.find((r) => r.status === 303)!;
  assert.equal(exchange.headers.location, '/%E8%AF%95?q=a%2Bb&q=2');
  assert.equal(exchange.headers['cache-control'], 'no-store');
  assert.equal(exchange.headers['referrer-policy'], 'no-referrer');
  const rawCookie = exchange.headers['set-cookie']![0];
  assert.match(rawCookie, /^__Host-cloudcli_preview=.+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
  const h = { host: 'preview.test', cookie: rawCookie.split(';')[0] };
  assert.equal((await request(p, '/asset', { host: h.host, authorization: 'Bearer fixture' })).status, 401);
  assert.equal((await request(mainPort, '/api/local-proxy/tickets', { cookie: h.cookie }, 'POST')).status, 401);
  assert.equal((await request(p, '/asset', { ...h, 'service-worker': 'script' })).status, 403);
  assert.deepEqual((await request(p, '/asset', h)).body, Buffer.from([0, 255, 127]));
  assert.equal((await request(p, '/asset', h, 'HEAD')).body.length, 0);
  const path = '/api/user/%2525?q=1%2B2&q=3&port=' + mainPort;
  const r = await request(p, path, {
    ...h,
    authorization: 'Bearer never-forward',
    'x-api-key': 'secret',
    'x-forwarded-host': 'other.test',
  });
  const data = JSON.parse(r.body.toString());
  assert.equal(data.url, path);
  assert.equal(data.headers.host, '127.0.0.1:' + upPort);
  for (const k of ['cookie', 'authorization', 'x-api-key', 'x-forwarded-host'])
    assert.equal(data.headers[k], undefined);
  for (const k of ['set-cookie', 'clear-site-data', 'refresh', 'service-worker-allowed'])
    assert.equal(r.headers[k], undefined);
  assert.equal(r.headers['referrer-policy'], 'same-origin');
  assert.equal(r.headers['content-security-policy'], "default-src 'self'");
  for (const origin of ['https://app.test', 'https://preview.test:444', 'null', '']) {
    assert.equal(
      (
        await request(
          p,
          '/form',
          { ...h, origin, 'sec-fetch-site': 'same-origin', 'x-forwarded-origin': 'https://preview.test' },
          'POST',
        )
      ).status,
      403,
    );
  }
  for (const valid of [{ origin }, { 'sec-fetch-site': 'same-origin', referer: origin + '/form' }] as Record<
    string,
    string
  >[]) {
    const out = await request(p, '/form', { ...h, ...valid, 'content-type': 'text/plain' }, 'POST', 'hello');
    const echoed = JSON.parse(out.body.toString());
    assert.equal(echoed.body, 'hello');
    assert.equal(echoed.headers.origin, 'http://127.0.0.1:' + upPort);
  }
  assert.equal((await request(p, '/form', h, 'POST')).status, 403);
  assert.equal((await request(p, '/move', h)).headers.location, '/' + encodeURI('中文'));
  assert.equal((await request(p, '/move-other', h)).headers.location, undefined);
  const second = createPreviewListener(new PreviewGrants(origin, String(p), 'https://app.test'));
  assert.equal(await second.start(mainPort, 5173), false);
  second.close();
  listener.close();
  assert.equal((await mint()).status, 503);
  assert.equal((await request(mainPort, '/health')).status, 200);
});
