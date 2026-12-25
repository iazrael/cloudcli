import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';

import { AppError } from '@/shared/utils.js';

import { isLocalMachineHost } from '../../../shared/networkHosts.js';

const MINUTE = 60_000;
const SESSION_TTL = 8 * 60 * MINUTE;
const secret = () => randomBytes(32).toString('base64url');
const invalid = () =>
  new AppError('A plain HTTP loopback URL on an allowed port is required.', {
    code: 'LOCAL_PROXY_INVALID_TARGET',
    statusCode: 400,
  });

type Grant = { userId: string; port: number; path: string; authDeadline: number };
type Entry = { grant: Grant; until: number };

function configuredOrigin(raw: string | undefined, allowHttp = false): URL | null {
  if (!raw || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    return (!allowHttp && url.protocol !== 'https:') || url.hostname.endsWith('.') || !url.hostname
      ? null
      : url;
  } catch {
    return null;
  }
}

// Compare DNS names independent of case/final dot (never forwarded headers).
// The port is '' for HTTPS on 443, as it is in a Host header.
function address(value: string): { name: string; port: string } | null {
  try {
    const url = new URL(value);
    return { name: url.hostname.toLowerCase().replace(/\.$/, ''), port: url.port };
  } catch {
    return null;
  }
}

/** Used by the isolated preview listener and the main ticket router; state dies with the process. */
export class PreviewGrants {
  readonly origin: URL | null;
  readonly listenPort: number;
  /** The main site has the same hostname, so only the port tells the two apart. */
  private readonly sharesHostname: boolean;
  private active = false;
  private blockedPorts = new Set<number>();
  private tickets = new Map<string, Entry>();
  private sessions = new Map<string, Entry>();

  constructor(
    origin: string | undefined,
    port: string | undefined,
    mainPublicUrl: string | undefined,
    private readonly now = Date.now,
  ) {
    const preview = configuredOrigin(origin);
    const main = configuredOrigin(mainPublicUrl?.trim(), true);
    // Fail closed without disabling the main application on a bad deployment config.
    // The hostname may be shared when both URLs are HTTPS on different ports: a
    // browser keeps storage per origin, port included, and the login is a bearer
    // token in the main origin's storage, never a cookie, which ignores ports.
    this.sharesHostname = !!preview && !!main && address(preview.href)?.name === address(main.href)?.name;
    const separate = !this.sharesHostname || (main?.protocol === 'https:' && preview?.port !== main.port);
    this.origin = preview && main && separate ? preview : null;
    this.listenPort = /^\d{1,5}$/.test(port ?? '3032') ? Number(port ?? '3032') : 0;
  }

  configurePorts(main: number, vite: number) {
    this.blockedPorts = new Set([main, vite, this.listenPort]);
    return (
      !!this.origin &&
      this.listenPort > 0 &&
      this.listenPort <= 65535 &&
      main !== this.listenPort &&
      vite !== this.listenPort
    );
  }

  setListening(active: boolean) {
    this.active = active;
    if (!active) {
      this.tickets.clear();
      this.sessions.clear();
    }
  }

  isPreviewTraffic(headers: IncomingHttpHeaders): boolean {
    if (!this.origin) return false;
    const preview = address(this.origin.href);
    return [address('https://' + (headers.host ?? '')), address(headers.origin ?? '')].some(
      (source) => source?.name === preview?.name && (!this.sharesHostname || source?.port === preview?.port),
    );
  }

  mint(rawUrl: unknown, userId: string, authDeadline: number) {
    if (!this.active || !this.origin)
      throw new AppError(
        'Remote preview is unavailable. Configure a separate HTTPS preview host and listener.',
        {
          code: 'LOCAL_PROXY_UNAVAILABLE',
          statusCode: 503,
        },
      );
    const now = this.now();
    if (!userId || !Number.isFinite(authDeadline) || authDeadline <= now)
      throw new AppError('A current CloudCLI login is required.', {
        code: 'LOCAL_PROXY_UNAUTHORIZED',
        statusCode: 401,
      });
    if (
      typeof rawUrl !== 'string' ||
      !/^http:\/\/[^/]/i.test(rawUrl) ||
      rawUrl.length > 8192 ||
      /[\\\u0000-\u001f\u007f]/.test(rawUrl)
    )
      throw invalid();
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      throw invalid();
    }
    const port = Number(target.port || 80);
    if (
      target.protocol !== 'http:' ||
      target.username ||
      target.password ||
      !isLocalMachineHost(target.hostname) ||
      (target.hostname.startsWith('127.') && !isIP(target.hostname)) ||
      !port ||
      this.blockedPorts.has(port) ||
      target.pathname.startsWith('//') ||
      target.pathname.startsWith('/_cloudcli-preview/')
    )
      throw invalid();
    const token = secret();
    this.prune(this.tickets);
    this.tickets.set(token, {
      grant: { userId, port, path: target.pathname + target.search + target.hash, authDeadline },
      until: Math.min(now + MINUTE, authDeadline),
    });
    return { previewUrl: this.origin.origin + '/_cloudcli-preview/redeem?t=' + token };
  }

  redeem(token: string, previous?: string) {
    const entry = this.tickets.get(token);
    this.tickets.delete(token); // No await between lookup and consumption.
    const now = this.now();
    if (!this.active || !entry || entry.until <= now) return null;
    this.prune(this.sessions);
    if (previous) this.sessions.delete(previous);
    const session = secret();
    const until = Math.min(now + SESSION_TTL, entry.grant.authDeadline);
    this.sessions.set(session, { grant: entry.grant, until });
    return { session, path: entry.grant.path, seconds: Math.floor((until - now) / 1000) };
  }

  target(token?: string) {
    const entry = token && this.sessions.get(token);
    if (!this.active || !entry || entry.until <= this.now()) return null;
    return entry.grant.port;
  }

  private prune(entries: Map<string, Entry>) {
    const now = this.now();
    for (const [key, entry] of entries) if (entry.until <= now) entries.delete(key);
  }
}
