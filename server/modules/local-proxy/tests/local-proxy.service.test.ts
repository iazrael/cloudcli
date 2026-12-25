import assert from 'node:assert/strict';
import test from 'node:test';

import { PreviewGrants } from '../local-proxy.service.js';

test('configuration requires HTTPS bare origin and a free non-control port', () => {
  for (const value of [
    undefined,
    '',
    'http://preview.test',
    'https://u@preview.test',
    'https://a/b',
    'https://a/?',
    'https://a/#',
    'https://a./',
  ]) {
    assert.equal(new PreviewGrants(value, '3032', 'https://app.test').configurePorts(3030, 5173), false, value);
  }
  for (const port of ['-1', '0', '65536', '1e3', '3032x', '3030', '5173']) {
    assert.equal(
      new PreviewGrants('https://preview.test', port, 'https://app.test').configurePorts(3030, 5173),
      false,
      port,
    );
  }
});

test('only the real host/origin identifies preview traffic even before readiness', () => {
  const g = new PreviewGrants('https://preview.test', undefined, 'https://app.test');
  for (const headers of [{ host: 'PREVIEW.test.:443' }, { origin: 'https://preview.test:444' }])
    assert.ok(g.isPreviewTraffic(headers));
  assert.equal(g.isPreviewTraffic({ host: 'app.test', 'x-forwarded-host': 'preview.test' }), false);
});

test('one-use ticket binds the entire target; maximum session life is min(8h, JWT expiry)', () => {
  let now = 50_000;
  const g = new PreviewGrants('https://preview.test', '3032', 'http://app.test', () => now);
  const upstream = 'http://localhost:5174/%E8%AF%95/%2525?q=a%2Bb&q=2#top';
  const mint = (deadline: number) =>
    new URL(g.mint(upstream, 'u1', deadline).previewUrl).searchParams.get('t')!;
  g.configurePorts(3030, 5173);
  assert.throws(() => mint(now + 5000), /unavailable/);
  g.setListening(true);
  for (const u of [
    'http://localhost:3030',
    'http://localhost:3032',
    'http://localhost:5173',
    'http://127.example.org:90',
    'http://u@localhost:90',
    'https://localhost',
    'http://site.test',
    'http://localhost:0',
    'http:localhost:90',
    'http://localhost:90/..//other',
    'http://localhost:90/_cloudcli-preview/redeem',
  ]) {
    assert.throws(() => g.mint(u, 'u', now + 5000), /loopback/, u);
  }
  for (const deadline of [NaN, Infinity, now]) assert.throws(() => mint(deadline));
  const t = mint(now + 10000);
  const session = g.redeem(t)!;
  assert.equal(session.seconds, 10);
  assert.equal(session.path, '/%E8%AF%95/%2525?q=a%2Bb&q=2#top');
  assert.equal(g.redeem(t), null);
  assert.equal(g.target(session.session), 5174);
  now += 10000;
  assert.equal(g.target(session.session), null);
  const long = mint(now + 20 * 3600_000);
  assert.equal(g.redeem(long)?.seconds, 8 * 3600);
  const old = mint(now + 3600_000);
  now += 60000;
  assert.equal(g.redeem(old), null);
});

test('exchange in same browser revokes old session without granting arbitrary ports', () => {
  const g = new PreviewGrants('https://preview.test', '3032', 'https://app.test');
  g.configurePorts(3030, 5173);
  g.setListening(true);
  const mint = (port: number) =>
    new URL(g.mint('http://localhost:' + port, '1', Date.now() + 120000).previewUrl).searchParams.get('t')!;
  const a = g.redeem(mint(4301))!;
  assert.equal(g.redeem('bad', a.session), null);
  assert.equal(g.target(a.session), 4301);
  const b = g.redeem(mint(4302), a.session)!;
  assert.equal(g.target(a.session), null);
  assert.equal(g.target(b.session), 4302);
  g.setListening(false);
  assert.equal(g.target(b.session), null);
});

test('one hostname on two HTTPS ports keeps the preview and the main site apart', () => {
  for (const [main, preview, mainHost, previewHost] of [
    ['https://app.test', 'https://app.test:8444', 'app.test', 'app.test:8444'],
    ['https://app.test:8444', 'https://app.test', 'app.test:8444', 'app.test'],
  ]) {
    const g = new PreviewGrants(preview, '3032', main);
    assert.ok(g.configurePorts(3030, 5173), preview);
    for (const headers of [{ host: previewHost }, { host: previewHost.replace('app.test', 'APP.test.') }, { host: mainHost, origin: preview }])
      assert.ok(g.isPreviewTraffic(headers), JSON.stringify(headers));
    for (const headers of [{ host: mainHost }, { host: mainHost, origin: main }, { host: 'localhost:3030' }])
      assert.equal(g.isPreviewTraffic(headers), false, JSON.stringify(headers));
    g.setListening(true);
    const { previewUrl } = g.mint('http://localhost:4100', '1', Date.now() + 10000);
    assert.equal(new URL(previewUrl).origin, preview);
  }
});

test('missing or invalid main public URL, or an address shared with the main site, disables both preview and main guard', () => {
  for (const main of [
    undefined,
    '',
    'invalid',
    'https://user@app.test',
    'https://preview.test',
    'https://preview.test:443',
    'http://PREVIEW.TEST',
    'http://preview.test:8080',
    'https://preview.test.',
  ]) {
    const g = new PreviewGrants('https://preview.test', '3032', main);
    assert.equal(g.configurePorts(3030, 5173), false, main);
    assert.equal(g.isPreviewTraffic({ host: 'preview.test', origin: 'https://preview.test' }), false, main);
    assert.throws(() => g.mint('http://localhost:4100', '1', Date.now() + 10000), /unavailable/);
  }
  const g = new PreviewGrants('https://preview.test', '3030', 'http://app.test');
  assert.equal(g.configurePorts(3030, 5173), false);
  assert.ok(g.isPreviewTraffic({ host: 'preview.test' }));
});
