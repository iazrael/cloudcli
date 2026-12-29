import { randomUUID } from 'node:crypto';

import { botsService } from '@/modules/bots/index.js';
import { projectsDb, userDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { loadWeixinPackage } from './im-weixin-transport.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import type { ImCredentialsService } from './im-credentials.service.js';
import type { ImConnectionManager } from './im-connection-manager.service.js';

const ttlMs = 5 * 60_000;
type Identity = { accountId: string; token: string; baseUrl: string; userId?: string };
type Phase = 'starting' | 'qr' | 'scanned' | 'pin' | 'verified' | 'failed';
type Challenge = {
  id: string; bot: string; principal: number; expiresAt: number; controller: AbortController;
  connectionId?: string; configVersion?: number; phase: Phase; qr?: string; result?: Identity;
  pin?: (pin: string) => void; pinRetry?: boolean; error?: string; timer?: NodeJS.Timeout;
};
type Login = (opts: {
  bindOwnerMode: 'self'; verifyPin: boolean; signal: AbortSignal; timeoutMs: number;
  onQRCode: (content: string) => void; onRealNameQRCode: (content: string, signal: AbortSignal) => void; onStatus: (s: string) => void;
  onVerifyCode: (request: { signal: AbortSignal; retry: boolean }) => Promise<string>;
}) => Promise<Identity>;

function fail(code: string, statusCode: number): never {
  throw new AppError(code, { code, statusCode });
}

/**
 * Bounded, ephemeral Weixin QR/PIN login coordinator. Only an explicit authenticated
 * commit writes a credential, never an asynchronous completion from an abandoned tab.
 *
 * Consumers: `im-channels.routes.ts` and `im-weixin-login.test.ts`.
 */
export function createWeixinLoginService(deps: {
  db: ImDatabaseService; credentials: ImCredentialsService; connectionManager: ImConnectionManager;
  loadLogin?: () => Promise<Login>;
  canManage?: (bot: string, principal: number) => boolean;
}) {
  const sessions = new Map<string, Challenge>();
  const loadLogin = deps.loadLogin ?? (async () => (await loadWeixinPackage()).startWeixinLogin);
  function assertAccess(bot: string, principal: number) {
    if (!Number.isSafeInteger(principal) || principal <= 0) fail('AUTH_USER_REQUIRED', 401);
    const allowed = deps.canManage ? deps.canManage(bot, principal) : (() => {
      // This server has one installation owner. Never substitute that user for a missing principal.
      if (!userDb.isActiveInstallationOwner(principal)) return false;
      const target = botsService.getBotById(bot);
      const project = target && projectsDb.getProjectPath(target.projectPath);
      return target?.status === 'active' && !!project && !project.isArchived;
    })();
    if (!allowed) fail('IM_WEIXIN_FORBIDDEN', 403);
  }
  function forget(c: Challenge) {
    sessions.delete(c.id);
    clearTimeout(c.timer);
    c.controller.abort();
    c.qr = undefined; c.result = undefined; c.pin = undefined;
  }
  const alive = (c: Challenge) => sessions.get(c.id) === c && !c.controller.signal.aborted && Date.now() < c.expiresAt;
  function challenge(bot: string, principal: number, id: string) {
    assertAccess(bot, principal);
    const c = sessions.get(id);
    if (!c || c.bot !== bot || c.principal !== principal || !alive(c)) fail('IM_WEIXIN_CHALLENGE_GONE', 404);
    return c;
  }
  function existing(bot: string, principal: number, connectionId: string) {
    const row = deps.db.getConnectionById(connectionId);
    if (!row || row.bot_id !== bot || row.platform !== 'weixin') fail('IM_WEIXIN_CONNECTION_GONE', 409);
    const owner = deps.credentials.resolveWeixinCredentials(row.credential_ref);
    const binding = deps.db.findActiveBinding(row.connection_id, row.workspace_id, owner.ownerId);
    if (!binding || binding.principal_user_id !== principal || binding.scope !== 'dm_only') fail('IM_WEIXIN_OWNER_MISMATCH', 409);
    return { row, owner };
  }
  const view = (c: Challenge) => ({ id: c.id, phase: c.phase, expiresAt: c.expiresAt,
    ...(c.phase === 'qr' ? { qr: c.qr } : {}),
    ...(c.phase === 'pin' && c.pinRetry ? { pinRetry: true } : {}),
    ...(c.error ? { error: c.error } : {}) });
  return {
    async start(bot: string, principal: number, connectionId?: string) {
      assertAccess(bot, principal);
      const configVersion = connectionId ? existing(bot, principal, connectionId).row.config_version : undefined;
      let login: Login;
      try { login = await loadLogin(); } catch { return fail('IM_WEIXIN_PACKAGE_UNAVAILABLE', 503); }
      assertAccess(bot, principal);
      // Enforce single flight after the async package lookup.
      if ([...sessions.values()].some(c => c.bot === bot) || sessions.size >= 4) fail('IM_WEIXIN_LOGIN_BUSY', 409);
      const c: Challenge = { id: randomUUID(), bot, principal, connectionId, configVersion, phase: 'starting',
        expiresAt: Date.now() + ttlMs, controller: new AbortController() };
      sessions.set(c.id, c); c.timer = setTimeout(() => forget(c), ttlMs); c.timer.unref();
      // Both QR types stay in the same ephemeral, same-principal channel. Self binding
      // normally does not need the separate real-name QR supplied by the SDK.
      function displayQr(content: string) {
        if (!alive(c)) return;
        if (typeof content !== 'string' || !content || Buffer.byteLength(content) > 8192) fail('IM_WEIXIN_QR_INVALID', 400);
        c.qr = content; c.phase = 'qr'; c.pin = undefined; c.pinRetry = undefined;
      }
      void Promise.resolve().then(() => login({
        signal: c.controller.signal, bindOwnerMode: 'self', verifyPin: true, timeoutMs: ttlMs,
        onQRCode: displayQr,
        onRealNameQRCode: (content, signal) => { if (!signal.aborted) displayQr(content); },
        onStatus: status => {
          if (alive(c) && (status === 'scaned' || status === 'scaned_but_redirect')) { c.qr = undefined; c.phase = 'scanned'; }
        },
        onVerifyCode: ({ signal, retry }) => new Promise<string>((resolve, reject) => {
          if (!alive(c) || signal.aborted) return reject(new Error('cancelled'));
          c.qr = undefined; c.phase = 'pin'; c.pinRetry = Boolean(retry);
          const aborted = () => reject(new Error('cancelled'));
          signal.addEventListener('abort', aborted, { once: true });
          c.pin = pin => { signal.removeEventListener('abort', aborted); resolve(pin); };
        }),
      })).then(result => {
        if (!alive(c)) return;
        if (!result?.userId || !result.accountId || !result.token) fail('IM_WEIXIN_OWNER_MISSING', 400);
        c.qr = undefined; c.pin = undefined; c.result = result; c.phase = 'verified';
      }).catch((error: unknown) => {
        // An abandoned or cancelled challenge is no longer alive and returns above,
        // so a rejection that lands here is a real login failure worth a log line.
        if (!alive(c)) return;
        c.result = undefined; c.pin = undefined; c.qr = undefined; c.phase = 'failed'; c.error = 'IM_WEIXIN_LOGIN_FAILED';
        console.warn('[ImWeixinLogin] QR/PIN login failed:', {
          botId: bot,
          challengeId: c.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return view(c);
    },
    status(bot: string, principal: number, id: string) { return view(challenge(bot, principal, id)); },
    pin(bot: string, principal: number, id: string, value: string) {
      const c = challenge(bot, principal, id);
      if (c.phase !== 'pin' || !c.pin || !/^\d{1,16}$/.test(value)) fail('IM_WEIXIN_PIN_INVALID', 409);
      const resolve = c.pin; c.pin = undefined; c.pinRetry = undefined; c.phase = 'scanned'; resolve(value); return view(c);
    },
    cancel(bot: string, principal: number, id: string) { forget(challenge(bot, principal, id)); },
    async commit(bot: string, principal: number, id: string) {
      const c = challenge(bot, principal, id);
      const result = c.result;
      if (c.phase !== 'verified' || !result?.userId) fail('IM_WEIXIN_NOT_VERIFIED', 409);
      forget(c); // one-shot commit; all checks + durable writes below are synchronous.
      const prev = c.connectionId ? existing(bot, principal, c.connectionId) : undefined;
      if (prev && (prev.row.config_version !== c.configVersion || prev.owner.accountId !== result.accountId
        || prev.owner.ownerId !== result.userId)) fail('IM_WEIXIN_OWNER_MISMATCH', 409);
      const secret = deps.credentials.saveWeixinCredentials({ accountId: result.accountId, ownerId: result.userId,
        token: result.token, baseUrl: result.baseUrl });
      let row;
      try {
        row = prev ? deps.db.updateConnection(prev.row.connection_id, { ...secret, bumpConfigVersion: true })
          : deps.db.createVerifiedOwnerConnection({ platform: 'weixin', ...secret, displayName: 'WeChat',
            workspaceId: result.accountId, externalUserId: result.userId, principalUserId: principal, botId: bot });
        if (!row) throw new Error('missing');
      } catch (error) {
        deps.credentials.deleteCredentials(secret.credentialRef);
        console.warn('[ImWeixinLogin] Failed to persist Weixin connection:', {
          botId: bot,
          connectionId: c.connectionId ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        return fail('IM_WEIXIN_CONNECTION_CONFLICT', 409);
      }
      if (prev) deps.credentials.deleteCredentials(prev.row.credential_ref);
      if (row.enabled && deps.connectionManager.isAutoConnectEnabled()) await deps.connectionManager.startConnection(row.connection_id);
      return { connectionId: row.connection_id };
    },
  };
}
