import http from 'node:http';

import express, { type Request, type Response } from 'express';

import { forwardToLoopbackService } from '@/shared/utils.js';

import { isLocalMachineHost } from '../../../shared/networkHosts.js';

import type { PreviewGrants } from './local-proxy.service.js';

const COOKIE = '__Host-cloudcli_preview';
const REDEEM = '/_cloudcli-preview/redeem';
const reads = new Set(['GET', 'HEAD']);
const writes = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const readHeaders = [
  'accept',
  'accept-language',
  'accept-encoding',
  'range',
  'user-agent',
  'if-none-match',
  'if-modified-since',
];
const writeHeaders = ['content-type', 'content-length', 'content-encoding', 'x-requested-with'];

function sessionCookie(req: Request) {
  return req.headers.cookie
    ?.split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(COOKIE + '='))
    ?.slice(COOKIE.length + 1);
}

function safeResponseHeaders(
  source: http.IncomingHttpHeaders,
  port: number,
  path: string,
): http.OutgoingHttpHeaders {
  // Allowlist representation metadata only, not ambient authority (cookies,
  // service workers, reporting endpoints, Alt-Svc, Refresh, CORS, auth challenges).
  const headers: http.OutgoingHttpHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'same-origin' };
  for (const key of [
    'content-type',
    'content-length',
    'content-encoding',
    'content-range',
    'accept-ranges',
    'content-disposition',
    'content-language',
    'etag',
    'last-modified',
    'content-security-policy',
    'content-security-policy-report-only',
    'x-content-type-options',
    'x-frame-options',
    'vary',
  ]) {
    if (source[key] !== undefined) headers[key] = source[key];
  }
  if (typeof source.location === 'string') {
    const base = 'http://127.0.0.1:' + port;
    try {
      const target = new URL(source.location, new URL(path, base));
      if (
        target.protocol === 'http:' &&
        isLocalMachineHost(target.hostname) &&
        !target.username &&
        !target.password &&
        Number(target.port || 80) === port &&
        !target.pathname.startsWith('//')
      ) {
        headers.location = target.pathname + target.search + target.hash;
      }
    } catch {
      console.warn('[Preview] Invalid redirect ignored.');
    }
  }
  return headers;
}

function handle(req: Request, res: Response, grants: PreviewGrants): void {
  const origin = grants.origin!;
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (req.headers.host?.toLowerCase() !== origin.host) {
    res.sendStatus(421);
    return;
  }
  const path = req.originalUrl;
  if (!path.startsWith('/') || path.startsWith('//') || /[\\#\u0000-\u0020\u007f]/.test(path)) {
    res.sendStatus(400);
    return;
  }
  const cookie = sessionCookie(req);
  if (req.path === REDEEM) {
    if (req.method !== 'GET') {
      res.sendStatus(405);
      return;
    }
    const t = new URL(path, origin).searchParams.get('t');
    const redeemed = t && grants.redeem(t, cookie);
    if (!redeemed) {
      res.sendStatus(401);
      return;
    }
    res.setHeader(
      'Set-Cookie',
      COOKIE +
        '=' +
        redeemed.session +
        '; Path=/; Max-Age=' +
        redeemed.seconds +
        '; HttpOnly; Secure; SameSite=Lax',
    );
    res.status(303).setHeader('Location', redeemed.path);
    res.end();
    return;
  }
  if (req.path.startsWith('/_cloudcli-preview/')) {
    res.sendStatus(404);
    return;
  }
  if (req.headers['service-worker'] || req.headers['sec-fetch-dest'] === 'serviceworker') {
    res.sendStatus(403);
    return;
  }
  const port = grants.target(cookie);
  if (!port) {
    res.sendStatus(401);
    return;
  }
  const write = writes.has(req.method);
  if (!write && !reads.has(req.method)) {
    res.sendStatus(405);
    return;
  }
  const targetOrigin = 'http://127.0.0.1:' + port;
  const headers: Record<string, string> = { host: '127.0.0.1:' + port };
  if (write) {
    let referer: URL | undefined;
    try {
      if (req.headers.referer) referer = new URL(req.headers.referer);
    } catch {
      console.warn('[Preview] Invalid referer ignored.');
    }
    const originAllowed =
      req.headers.origin !== undefined
        ? req.headers.origin === origin.origin
        : req.headers['sec-fetch-site'] === 'same-origin' && referer?.origin === origin.origin;
    if (!originAllowed) {
      res.sendStatus(403);
      return;
    }
    headers.origin = targetOrigin;
    if (referer?.origin === origin.origin) headers.referer = targetOrigin + referer.pathname + referer.search;
  }
  for (const key of write ? [...readHeaders, ...writeHeaders] : readHeaders) {
    const value = req.headers[key];
    if (typeof value === 'string') headers[key] = value;
  }
  forwardToLoopbackService(
    {
      port,
      path,
      encodedPath: true,
      method: req.method,
      headers,
      ...(write ? { bodyStream: req } : {}),
      transformResponseHeaders: (h) => safeResponseHeaders(h, port, path),
    },
    res,
    () => {
      if (!res.headersSent) res.sendStatus(502);
      else res.destroy();
    },
  );
}

/** The server entrypoint starts this listener only after the main port is bound. */
export function createPreviewListener(grants: PreviewGrants) {
  let listener: http.Server | undefined;
  return {
    async start(mainPort: number, vitePort: number): Promise<boolean> {
      if (!grants.configurePorts(mainPort, vitePort)) return false;
      const app = express();
      app.disable('x-powered-by');
      app.use((req, res) => handle(req, res, grants));
      listener = http.createServer(app);
      listener.on('upgrade', (_req, socket) => socket.destroy());
      listener.on('close', () => grants.setListening(false));
      const server = listener;
      return new Promise((resolve) => {
        server.on('error', () => {
          grants.setListening(false);
          resolve(false);
        });
        server.listen(grants.listenPort, '127.0.0.1', () => {
          grants.setListening(true);
          resolve(true);
        });
      });
    },
    close() {
      grants.setListening(false);
      if (listener?.listening) {
        listener.close();
        listener.closeAllConnections();
      }
    },
  };
}
