import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import express from 'express';
import type { RequestHandler } from 'express';
import { z } from 'zod';

import { MEDIA_CACHE_SECONDS, type createMediaTicketService } from '@/modules/media/media-ticket.service.js';
import { errorStatusCode } from '@/shared/utils.js';

const text = z.string().min(1).max(8192).refine((value) => !value.includes('\0'));
const sourceSchema = z.discriminatedUnion('kind', [
  z.object({ id: text, kind: z.literal('asset'), filename: text, projectId: text.optional(), fallbackPath: text.optional() }).strict(),
  z.object({ id: text, kind: z.literal('project'), projectId: text, path: text }).strict(),
  z.object({ id: text, kind: z.literal('external'), path: text, projectId: text.optional(), projectFallback: z.boolean().optional() }).strict(),
]);
const downloadSchema = z.object({
  file: sourceSchema,
  name: z.string().min(1).max(255).regex(/^[^/\\\u0000-\u001f\u007f]+$/).optional(),
}).strict();
const batchSchema = z.object({ files: z.array(sourceSchema).min(1).max(50) }).strict()
  .refine(({ files }) => new Set(files.map(({ id }) => id)).size === files.length);

type ByteRange = { start: number; end: number };

const CLIENT_DISCONNECT_CODES = new Set([
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_UNABLE_TO_PIPE',
  'ECONNRESET',
  'EPIPE',
  'ABORT_ERR',
]);

function isClientDisconnect(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && CLIENT_DISCONNECT_CODES.has(code);
}

function isResponseClosed(response: express.Response): boolean {
  return response.destroyed || response.closed || response.writableEnded;
}

type SigningRequest = express.Request & { user?: { id?: string | number }; authExpiresAt?: number };

/** Reads the authenticate middleware's user id and auth expiry off a signing route request. */
function signingAuth(request: express.Request): { userId: string | null; authExpiresAt?: number } {
  const { user, authExpiresAt } = request as SigningRequest;
  return { userId: user?.id === undefined ? null : String(user.id), authExpiresAt };
}

/**
 * 解析单区间 `Range` 请求头（`bytes=start-end` 或后缀 `bytes=-N`），收敛到文件内的闭区间。
 * 语法不合法（含逗号多区间）或 `If-Range` 与当前 ETag 不匹配（文件已变）时忽略区间回退全量；
 * 可解析但无法满足（首字节越界，含空文件）时置 `unsatisfiable`，由路由回 416。
 */
function parseByteRange(header: string | undefined, size: number, etagChanged: boolean): { range: ByteRange | null; unsatisfiable: boolean } {
  if (!header || etagChanged) return { range: null, unsatisfiable: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return { range: null, unsatisfiable: false };
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return { range: null, unsatisfiable: true };
    return { range: { start: Math.max(0, size - suffix), end: size - 1 }, unsatisfiable: false };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || start > end) {
    // 首字节越界即不可满足（RFC 7233 建议 416）；last < first 属语法非法，忽略回退全量。
    return { range: null, unsatisfiable: start >= size };
  }
  return { range: { start, end }, unsatisfiable: false };
}

/** 供媒体装配使用；只有签名读取路由置于 API key 中间件前，签发仍走普通鉴权。 */
export function createMediaRouter(service: ReturnType<typeof createMediaTicketService>, authenticate: RequestHandler) {
  const signed = express.Router();
  const signing = express.Router();
  const fail = (error: unknown, response: express.Response) => {
    if (isResponseClosed(response) || isClientDisconnect(error)) {
      if (!response.destroyed) response.destroy();
      return;
    }
    const status = errorStatusCode(error);
    if (response.headersSent) { response.destroy(); return; }
    response.setHeader('Cache-Control', 'no-store');
    if (status >= 500) console.error('[Media] Request failed', error instanceof Error ? error.name : 'Unknown error');
    if (response.headersSent) { response.destroy(); return; }
    response.status(status).json({ error: status >= 500 ? 'Media request failed' : 'Media is unavailable' });
  };
  signing.post('/signed-urls', authenticate, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const parsed = batchSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid media batch' }); return; }
    const { userId, authExpiresAt } = signingAuth(request);
    if (userId === null) { response.sendStatus(401); return; }
    try {
      response.json({ files: await service.issueBatch(userId, parsed.data.files, authExpiresAt) });
    } catch (error) { fail(error, response); }
  });
  signing.post('/download-url', authenticate, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const parsed = downloadSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: 'Invalid download request' }); return; }
    const { userId, authExpiresAt } = signingAuth(request);
    if (userId === null) { response.sendStatus(401); return; }
    try {
      const [result] = await service.issueBatch(userId, [parsed.data.file], authExpiresAt, { name: parsed.data.name });
      response.status('status' in result ? result.status : 200).json(result);
    } catch (error) { fail(error, response); }
  });
  signed.get(['/signed', '/download'], async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (typeof request.query.ticket !== 'string' || request.query.ticket.length > 32_768) { response.sendStatus(403); return; }
    try {
      const download = request.path.toLowerCase().replace(/\/$/, '') === '/download';
      const file = await service.read(request.query.ticket, download);
      response.setHeader('Content-Type', file.contentType);
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      response.setHeader('Referrer-Policy', 'no-referrer');
      // 附件也能经文件编辑修改：允许与票据窗口等长的私有缓存，到期后用 ETag 再验证，最迟一个窗口内刷新。
      // The global /api no-store middleware sets Pragma too; clear it so the
      // media route's own Cache-Control is the only caching directive.
      response.removeHeader('Pragma');
      response.setHeader('Cache-Control', download ? 'no-store, no-transform' : `private, max-age=${MEDIA_CACHE_SECONDS}`);
      response.setHeader('ETag', file.etag);
      response.setHeader('Accept-Ranges', 'bytes');
      if (request.fresh) { response.status(304).end(); return; }
      const rangeHeader = typeof request.headers.range === 'string' ? request.headers.range : undefined;
      const ifRange = typeof request.headers['if-range'] === 'string' ? request.headers['if-range'] : undefined;
      const { range, unsatisfiable } = parseByteRange(rangeHeader, file.size, ifRange !== undefined && ifRange !== file.etag);
      if (unsatisfiable) {
        response.setHeader('Content-Range', `bytes */${file.size}`);
        response.status(416).end();
        return;
      }
      if (isResponseClosed(response)) return;
      // 打开文件时再次核对身份，避免检查与打开之间目标被替换。
      const stream = await file.open(range ?? undefined);
      try {
        // 打开文件期间若客户端已取消请求（如视频 Range 拖动/预加载中断），必须销毁流以关闭底层 FileHandle。
        if (isResponseClosed(response)) return;
        if (download) {
          const filename = file.source.kind === 'asset' ? file.source.filename : path.basename(file.source.path);
          response.attachment(file.downloadName ?? filename);
          response.setHeader('Content-Type', file.contentType);
        }
        if (range) {
          response.status(206);
          response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`);
          response.setHeader('Content-Length', range.end - range.start + 1);
        } else {
          response.setHeader('Content-Length', file.size);
        }
        await pipeline(stream, response);
      } finally {
        if (!stream.destroyed) stream.destroy();
      }
    } catch (error) { fail(error, response); }
  });
  return { signed, signing };
}
