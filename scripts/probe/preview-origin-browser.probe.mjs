// Run after npm run build. Optional PLAYWRIGHT_MODULE_PATH and CHROMIUM_EXECUTABLE.
// --same-host serves the preview on another HTTPS port of the main hostname.
// Uses openssl, throwaway TLS certificate, home, database, listeners and browser context.
import { createServer, request } from 'node:http';
import { createServer as tlsServer } from 'node:https';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const temporary = mkdtempSync(join(tmpdir(), 'cloudcli-preview-probe-'));
let child, browser;
const servers = [];
async function listen(s) {
  servers.push(s);
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return s.address().port;
}
const key = join(temporary, 'key.pem'),
  cert = join(temporary, 'cert.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=preview.localhost',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
  ],
  { stdio: 'ignore' },
);
try {
  const upstream = await listen(
    createServer((req, res) => {
      if (req.url === '/asset.js') {
        res.setHeader('Content-Type', 'application/javascript');
        return res.end('window.projectReady=true');
      }
      if (req.url === '/api/submit' || req.url === '/api/form') {
        let s = '';
        req.on('data', (c) => (s += c));
        return req.on('end', () => res.end(s));
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<title>Isolated project</title><script src="/asset.js"></script><h1>Preview</h1><form action="/api/form" method="POST"><input name="value" value="native"><button type="submit">Submit</button></form>',
      );
    }),
  );
  const reservation = createServer();
  const previewPort = await listen(reservation);
  await new Promise((r) => reservation.close(r));
  let mainPort;
  const sameHost = process.argv.includes('--same-host');
  const previewName = sameHost ? 'app.localhost' : 'preview.localhost';
  let appHost, previewHost;
  const front = (req, res) => {
    console.log('front', req.method, req.headers.host, req.url.split('?')[0]);
    const port = req.headers.host === previewHost ? previewPort : req.headers.host === appHost ? mainPort : 0;
    if (!port) {
      res.writeHead(404).end();
      return;
    }
    const dest = request(
      { hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      },
    );
    dest.on('error', () => res.writeHead(502).end());
    req.pipe(dest);
  };
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  const proxy = tlsServer(tls, front);
  proxy.on('tlsClientError', (e) => console.log('tls:', e.code));
  proxy.on('secureConnection', (s) => console.log('TLS OK', s.servername));
  const tlsPort = await listen(proxy);
  appHost = 'app.localhost:' + tlsPort;
  previewHost = previewName + ':' + (sameHost ? await listen(tlsServer(tls, front)) : tlsPort);
  const appOrigin = 'https://' + appHost;
  const origin = 'https://' + previewHost;
  const badConfig = process.argv.includes('--misconfigured');
  const env = {
    PATH: process.env.PATH,
    HOME: temporary,
    TMPDIR: temporary,
    HOST: '127.0.0.1',
    SERVER_PORT: '0',
    DATABASE_PATH: join(temporary, 'auth.db'),
    CLOUDCLI_SYNC_MANAGED_MCP: 'false',
    CLOUDCLI_PUBLIC_URL: badConfig ? origin : appOrigin,
    CLOUDCLI_PREVIEW_ORIGIN: origin,
    CLOUDCLI_PREVIEW_PORT: String(previewPort),
    NODE_ENV: 'production',
  };
  child = spawn(process.execPath, ['dist-server/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (c) => (logs += c));
  child.stderr.on('data', (c) => (logs += c));
  for (let i = 0; i < 500; i++) {
    const m = logs.match(/Server listening on bound port (\d+)/);
    if (m) {
      mainPort = Number(m[1]);
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!mainPort) throw new Error('Sandbox server not ready: ' + logs.slice(-1800));
  const root = 'http://127.0.0.1:' + mainPort;
  const reg = await fetch(root + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'fixture', password: 'synthetic-test-only' }),
  });
  const { token } = await reg.json();
  assert.ok(token, 'real registration issued a JWT');
  if (badConfig) {
    const get = await new Promise((resolve, reject) => {
      const req = request(root + '/health', { headers: { host: previewHost } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(get, 200);
    const login = await fetch(root + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'fixture', password: 'synthetic-test-only' }),
    });
    assert.ok((await login.json()).token);
    assert.equal(
      (
        await fetch(root + '/api/local-proxy/tickets', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'http://localhost:' + upstream }),
        })
      ).status,
      503,
    );
    console.log('PASS wrong public URL: health, registration, login succeed and preview disabled');
  } else {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: [
        '--no-proxy-server',
        '--host-resolver-rules=MAP app.localhost 127.0.0.1, MAP preview.localhost 127.0.0.1',
      ],
    });
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 393, height: 852 } });
    const app = await ctx.newPage();
    await app.goto(appOrigin + '/health');
    await app.evaluate(() => localStorage.setItem('fixture-main-marker', 'control-only'));
    const login = await fetch(root + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'fixture', password: 'synthetic-test-only' }),
    });
    const loginToken = (await login.json()).token;
    assert.ok(loginToken);
    const mintInBrowser = (token) =>
      app.evaluate(
        async ({ token, upstream }) => {
          const r = await fetch('/api/local-proxy/tickets', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'http://localhost:' + upstream + '/example?q=1' }),
          });
          return (await r.json()).data.previewUrl;
        },
        { token, upstream },
      );
    const url = await mintInBrowser(loginToken);
    const p = await ctx.newPage();
    await p.goto(url);
    await p.waitForFunction(() => window.projectReady === true);
    assert.equal(p.url(), origin + '/example?q=1');
    assert.equal(await p.title(), 'Isolated project');
    assert.equal(await p.evaluate(() => document.cookie), '');
    assert.equal(await p.evaluate(() => localStorage.getItem('fixture-main-marker')), null);
    // The project cannot reach into the main site through a window or frame either.
    assert.equal(await p.evaluate(() => window.opener), null);
    assert.equal(
      await p.evaluate(async (src) => {
        const frame = document.body.appendChild(document.createElement('iframe'));
        const loaded = new Promise((done) => frame.addEventListener('load', done, { once: true }));
        frame.src = src;
        await loaded;
        try {
          return frame.contentWindow.localStorage.getItem('fixture-main-marker');
        } catch (error) {
          return error.name;
        } finally {
          frame.remove();
        }
      }, appOrigin + '/health'),
      'SecurityError',
    );
    assert.equal(
      await p.evaluate(async () =>
        (
          await fetch('/api/submit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ok: true }),
          })
        ).text(),
      ),
      '{"ok":true}',
    );
    await Promise.all([p.waitForURL('**/api/form'), p.getByRole('button', { name: 'Submit' }).click()]);
    assert.equal(await p.locator('body').innerText(), 'value=native');
    assert.equal((await p.goto(url)).status(), 401);
    const cookie = (await ctx.cookies()).find((c) => c.name === '__Host-cloudcli_preview');
    assert.ok(cookie?.secure && cookie.httpOnly && cookie.domain === previewName);
    const another = await mintInBrowser(loginToken);
    assert.equal((await p.goto(another)).status(), 200);
    assert.notEqual(
      (await ctx.cookies()).find((c) => c.name === '__Host-cloudcli_preview')?.value,
      cookie.value,
    );
    const wrong = await new Promise((resolve, reject) => {
      const req = request(root + '/health', { headers: { host: previewHost } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(wrong, 403);
    const ws = await new Promise((resolve, reject) => {
      const q = request(
        root + '/ws',
        {
          headers: {
            host: previewHost,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            authorization: 'Bearer ' + token,
          },
        },
        (r) => {
          resolve(r.statusCode);
          r.resume();
        },
      );
      q.on('upgrade', (_r, s) => {
        s.destroy();
        reject(new Error('unexpected upgrade'));
      });
      q.on('error', reject);
      q.end();
    });
    assert.equal(ws, 401);
    console.log(
      'PASS compiled CloudCLI: registration → JWT → absolute ticket → 303, mobile-size Chromium HTML, root JS, native form POST and JSON POST, HttpOnly host-only cookie, separate storage, denied replay, guarded HTTP + WS. Test-local reverse proxy only.',
    );
  }
} finally {
  if (browser) await browser.close();
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 7000);
    await exited;
    clearTimeout(timer);
  }
  for (const s of servers.reverse())
    if (s.listening) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  rmSync(temporary, { recursive: true, force: true });
}
