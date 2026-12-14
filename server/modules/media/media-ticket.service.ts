import { createHmac } from 'node:crypto';

import jwt from 'jsonwebtoken';

import type { SignedMediaDependencies, SignedMediaRange, SignedMediaRequest, SignedMediaResult, SignedMediaSource } from '@/shared/types.js';
import { AppError, errorStatusCode } from '@/shared/utils.js';

const ISSUER = 'cloudcli-media';
const AUDIENCE = 'media-read';
const LIFETIME_SECONDS = 600;

/** 字节响应的私有缓存时长，与签发窗口等长；签名媒体路由响应用它设置 `Cache-Control: max-age`。 */
export const MEDIA_CACHE_SECONDS = LIFETIME_SECONDS;

function denied(): never {
  throw new AppError('Invalid or expired media ticket', { statusCode: 403, code: 'MEDIA_TICKET_INVALID' });
}

/** 供媒体路由及装配使用，签发单份媒体票据并重新校验文件读取。 */
export function createMediaTicketService(dependencies: SignedMediaDependencies) {
  const now = dependencies.now ?? (() => Math.floor(Date.now() / 1000));
  // 独立密钥保证媒体票据不能被登录鉴权当作登录 JWT 接受。
  const key = createHmac('sha256', dependencies.secret).update('cloudcli:media-read:v1').digest();

  return {
    async issueBatch(userId: string, requests: SignedMediaRequest[], authExpiresAt?: number): Promise<SignedMediaResult[]> {
      const issuedAt = now();
      // 票据按签发窗口确定性计算：iat 取窗口起点、寿命到下一窗口结束（最短 LIFETIME_SECONDS），
      // 同一资源在同一窗口内两次签发得到相同 URL，浏览器 HTTP 缓存以完整 URL 为键。
      const windowStart = Math.floor(issuedAt / LIFETIME_SECONDS) * LIFETIME_SECONDS;
      const expiresAt = Math.min(windowStart + LIFETIME_SECONDS * 2, authExpiresAt ?? Infinity);
      if (expiresAt <= issuedAt || !await dependencies.userExists(userId)) denied();
      // 顺序检查元数据，限制单批申请的磁盘并发。
      const results: SignedMediaResult[] = [];
      for (const { id, ...source } of requests) {
        try {
          const file = await dependencies.resolveMedia(source);
          const ticket = jwt.sign({ v: 1, purpose: AUDIENCE, source: file.source, sub: userId, iat: windowStart, exp: expiresAt }, key, {
            algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE,
          });
          results.push({ id, url: `/api/media/signed?ticket=${encodeURIComponent(ticket)}`, expiresAt: expiresAt * 1000 });
        } catch (error) {
          const status = errorStatusCode(error);
          if (status >= 500) console.error('[Media] Media inspection failed', error instanceof Error ? error.name : 'Unknown error');
          results.push({ id, status, error: status === 404 ? 'notFound' : status === 403 ? 'forbidden' : status === 415 ? 'decode' : 'failed' });
        }
      }
      return results;
    },

    async read(ticket: string) {
      let claims: { v: number; purpose: string; sub: string; source: SignedMediaSource; exp: number; iat: number };
      try {
        claims = jwt.verify(ticket, key, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, clockTimestamp: now() }) as typeof claims;
      } catch { denied(); }
      if (claims.v !== 1 || claims.purpose !== AUDIENCE || typeof claims.sub !== 'string'
        || !Number.isFinite(claims.exp) || !Number.isFinite(claims.iat) || claims.exp - claims.iat > LIFETIME_SECONDS * 2
        || !await dependencies.userExists(claims.sub)) denied();
      // 字节传输或返回 304 前都重新检查，目录权限和符号链接可能已变化。
      const file = await dependencies.resolveMedia(claims.source);
      return { ...file, open: (range?: SignedMediaRange) => dependencies.openMedia(file, range) };
    },
  };
}
