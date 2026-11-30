import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

import {
  LOCAL_PROXY_SESSION_COOKIE,
  buildProxyResponseHeaders,
  createProxyTicket,
  hasValidProxySession,
  redeemProxyTicket,
  resolveForwardPort,
} from '@/modules/local-proxy/local-proxy.service.js';
import { AppError, createApiSuccessResponse, forwardToLoopbackService } from '@/shared/utils.js';

const PROXY_PATH_PREFIX = '/api/local-proxy/p';

// Request headers worth passing to the local service. Everything else — above
// all `cookie` and `authorization` — is dropped so a local service can never
// see the caller's cloudcli credentials.
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'accept-encoding',
  'range',
  'user-agent',
  'if-none-match',
  'if-modified-since',
] as const;

// Methods that change state on the local service. They carry a body and are
// only accepted from the proxied page itself (see isSameOriginRequest).
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// What a write request needs on top of the read headers: the body's framing,
// and the header XHR libraries mark their requests with.
const FORWARDED_WRITE_HEADERS = [
  'content-type',
  'content-length',
  'transfer-encoding',
  'content-encoding',
  'x-requested-with',
] as const;

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }
    if (part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return undefined;
}

function wildcardPath(req: Request): string {
  return (req.params as Record<string, string>)['0'] ?? '';
}

// The upstream path, minus the single-use ticket that only concerns the proxy.
function buildUpstreamPath(req: Request): string {
  const query = new URLSearchParams(req.query as Record<string, string>);
  query.delete('ticket');
  const search = query.toString();
  return `/${wildcardPath(req)}${search ? `?${search}` : ''}`;
}

function buildForwardedHeaders(req: Request, port: number): Record<string, string> {
  const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
  const names = WRITE_METHODS.has(req.method)
    ? [...FORWARDED_REQUEST_HEADERS, ...FORWARDED_WRITE_HEADERS]
    : FORWARDED_REQUEST_HEADERS;
  for (const name of names) {
    const value = req.headers[name];
    if (typeof value === 'string') {
      headers[name] = value;
    }
  }
  if (WRITE_METHODS.has(req.method)) {
    // The request was verified as coming from the proxied page, so present it
    // as same-origin to the service too. Frameworks that compare Origin with
    // Host to stop CSRF (Next.js server actions, Django, Rails) would otherwise
    // reject every proxied form post.
    const target = `http://127.0.0.1:${port}`;
    if (typeof req.headers.origin === 'string') {
      headers.origin = target;
    }
    const referer = rewriteProxiedReferer(req.headers.referer, port);
    if (referer) {
      headers.referer = `${target}${referer}`;
    }
  }
  return headers;
}

// The path the proxied page was on, when the Referer is that page.
function rewriteProxiedReferer(referer: string | undefined, port: number): string | null {
  if (!referer) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(referer);
  } catch {
    return null;
  }
  const prefix = `${PROXY_PATH_PREFIX}/${port}/`;
  return url.pathname.startsWith(prefix)
    ? `/${url.pathname.slice(prefix.length)}${url.search}`
    : null;
}

/**
 * Whether a write request was sent by a page on the cloudcli origin — which,
 * for a request carrying the proxy cookie, means the proxied page.
 *
 * The cookie is SameSite=Lax, so a cross-site POST already goes without it;
 * this also turns away same-site pages on other hosts (e.g. other machines
 * under the same tailnet domain). Browsers send Sec-Fetch-Site on every
 * request; Origin, which they send on every POST, covers older ones.
 */
function isSameOriginRequest(req: Request): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string') {
    return site === 'same-origin';
  }
  const origin = req.headers.origin;
  const forwardedHost = req.headers['x-forwarded-host'];
  const host = (typeof forwardedHost === 'string' ? forwardedHost.split(',')[0] : req.headers.host)?.trim();
  if (typeof origin !== 'string' || !host) {
    return false;
  }
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Creates the routes that expose services listening on this machine to a remote
 * browser: `POST /tickets` mints a single-use ticket, `GET|HEAD /p/:port/*`
 * spends it and forwards the request, and `POST|PUT|PATCH|DELETE /p/:port/*`
 * forward the proxied page's own writes, body streamed as-is.
 *
 * Used by the server entrypoint, which injects the JWT middleware as
 * `authenticate` — only ticket creation runs behind it, because the forwarded
 * requests come from a browser that cannot set an Authorization header and
 * carry the proxy's own session cookie instead.
 */
export function createLocalProxyRouter(authenticate: RequestHandler): express.Router {
  const router = express.Router();

  // The body parser lives on this route (not the router): #1805 parses bodies
  // after auth, and the forward-only paths below carry no body.
  router.post('/tickets', authenticate, express.json({ limit: '1mb' }), (req: Request, res: Response) => {
    const url = (req.body as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string' || !url.trim()) {
      throw new AppError('A target url is required.', {
        code: 'LOCAL_PROXY_INVALID_TARGET',
        statusCode: 400,
      });
    }
    res.json(createApiSuccessResponse(createProxyTicket(url.trim())));
  });

  const forward = (req: Request, res: Response, next: NextFunction): void => {
    const port = resolveForwardPort(String(req.params.port ?? ''));
    const sessionToken = readCookie(req.headers.cookie, LOCAL_PROXY_SESSION_COOKIE);
    const isWrite = WRITE_METHODS.has(req.method);

    if (isWrite && !hasValidProxySession(sessionToken)) {
      // Tickets open a session on the first document load only.
      res.status(401).json({
        success: false,
        error: { code: 'LOCAL_PROXY_UNAUTHORIZED', message: 'This proxy link is no longer valid.' },
      });
      return;
    }
    if (isWrite && !isSameOriginRequest(req)) {
      res.status(403).json({
        success: false,
        error: { code: 'LOCAL_PROXY_CROSS_SITE', message: 'Only the proxied page itself can send this request.' },
      });
      return;
    }

    if (!hasValidProxySession(sessionToken)) {
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      const session = ticket ? redeemProxyTicket(ticket, port) : null;
      if (!session) {
        res.status(401).json({
          success: false,
          error: { code: 'LOCAL_PROXY_UNAUTHORIZED', message: 'This proxy link is no longer valid.' },
        });
        return;
      }

      // Hand the browser a cookie and bounce it to the same URL without the
      // ticket, so the secret stops appearing in the address bar, history and
      // the Referer of every subresource the page loads.
      res.setHeader(
        'Set-Cookie',
        `${LOCAL_PROXY_SESSION_COOKIE}=${session.sessionToken}; Path=/api/local-proxy; Max-Age=${session.maxAgeSeconds}; HttpOnly; SameSite=Lax`,
      );
      res.redirect(302, `${PROXY_PATH_PREFIX}/${port}${buildUpstreamPath(req)}`);
      return;
    }

    forwardToLoopbackService(
      {
        port,
        path: buildUpstreamPath(req),
        method: req.method,
        headers: buildForwardedHeaders(req, port),
        // No body parser runs on this router, so the request is still the raw
        // body stream.
        ...(isWrite ? { bodyStream: req } : {}),
        transformResponseHeaders: (headers, statusCode) => buildProxyResponseHeaders(headers, statusCode, port),
      },
      res,
      next,
    );
  };

  router.get('/p/:port/*', forward);
  router.head('/p/:port/*', forward);
  router.post('/p/:port/*', forward);
  router.put('/p/:port/*', forward);
  router.patch('/p/:port/*', forward);
  router.delete('/p/:port/*', forward);
  router.all('/p/:port/*', (_req: Request, res: Response) => {
    res.status(405).json({
      success: false,
      error: {
        code: 'LOCAL_PROXY_METHOD_NOT_ALLOWED',
        message: 'The local proxy serves GET, HEAD, POST, PUT, PATCH and DELETE.',
      },
    });
  });

  return router;
}

/**
 * Sends root-absolute requests made by a proxied page back into that page's
 * proxy prefix.
 *
 * Used by the server entrypoint, mounted ahead of every route: a page served
 * through the proxy still asks for `/assets/app.js` or its own `/api/login` on
 * the cloudcli origin, where they would hit the SPA's static files or the
 * app's own API. The Referer names the proxy prefix that page came from, which
 * is enough to redirect the request to the right local service.
 *
 * Only a document under the proxy prefix sends such a Referer, so cloudcli's
 * own pages are never redirected. A non-browser client can forge one, but that
 * only reroutes its own request into the proxy, which still needs the proxy
 * session cookie. Requests to the proxy itself are left alone.
 */
export const localProxyAbsolutePathFallback: RequestHandler = (req, res, next) => {
  if (req.path === '/api/local-proxy' || req.path.startsWith('/api/local-proxy/')) {
    next();
    return;
  }

  const referer = req.headers.referer;
  if (!referer) {
    next();
    return;
  }

  let refererPath: string;
  try {
    refererPath = new URL(referer, 'http://cloudcli.invalid').pathname;
  } catch {
    next();
    return;
  }

  const proxied = /^\/api\/local-proxy\/p\/(\d+)\//.exec(refererPath);
  if (!proxied) {
    next();
    return;
  }

  // 307 for anything but a read: a browser follows a 302 with a GET and drops
  // the body, so a page's root-absolute form post would arrive as a GET.
  const status = req.method === 'GET' || req.method === 'HEAD' ? 302 : 307;
  res.redirect(status, `${PROXY_PATH_PREFIX}/${proxied[1]}${req.originalUrl}`);
};
