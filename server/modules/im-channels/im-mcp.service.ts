import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { z } from 'zod';

import type { ImPlatform, SessionDynamicMcpServer } from '@/shared/types.js';

import {
  getImPlatformDriver,
  type ImOutboundSendInput,
  type ImPlatformTransport,
} from './im-platform-registry.service.js';

type Attachment = NonNullable<ImOutboundSendInput['attachment']>;
type Turn = {
  platform: ImPlatform;
  transport: ImPlatformTransport | null;
  root: string;
  hasSessionArtifactDirs: boolean;
  sessionArtifactDirs: () => string[];
  authorized: () => boolean;
  enqueue: (markdown: string, attachment?: Attachment) => void;
};
const defaultMaxBytes = 8 * 1024 * 1024;
const kinds = ['image','file','voice','video'] as const;

// MP4 audio shares the same ftyp header. Check for media data and a video
// handler in a real track, without interpreting bytes inside the media payload.
function hasMp4Video(bytes: Buffer): boolean {
  function contains(parent: Buffer, type: string, matches: (payload: Buffer) => boolean): boolean {
    for (let offset = 0; offset + 8 <= parent.length;) {
      let size = parent.readUInt32BE(offset);
      const header = size === 1 ? 16 : 8;
      if (offset + header > parent.length) return false;
      if (size === 1) size = Number(parent.readBigUInt64BE(offset + 8));
      else if (size === 0) size = parent.length - offset;
      if (size < header || size > parent.length - offset) return false;
      if (parent.toString('latin1',offset + 4,offset + 8) === type
        && matches(parent.subarray(offset + header,offset + size))) return true;
      offset += size;
    }
    return false;
  }
  return contains(bytes,'ftyp',payload => payload.length >= 8)
    && contains(bytes,'mdat',payload => payload.length > 0)
    && contains(bytes,'moov',moov => contains(moov,'trak',track =>
      contains(track,'mdia',media => contains(media,'hdlr',handler => handler.toString('latin1',8,12) === 'vide'))));
}

// Only these messages may be returned to the model. Filesystem errors contain host paths.
class ArtifactError extends Error {}

type AllowedRootAnchor = {
  trustedRealRoot: string;
  linkCheckRelative: string;
  policyRelative: string;
};

async function resolveAllowedArtifactAnchor(
  workspaceRoot: string,
  input: string,
  sessionArtifactDirs: readonly string[],
): Promise<AllowedRootAnchor> {
  const isContainedRelative = (rel: string): boolean =>
    Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);

  const absolute = path.resolve(workspaceRoot, input);
  const realWorkspaceRoot = await realpath(workspaceRoot);

  for (const candidateWorkspace of [path.resolve(workspaceRoot), realWorkspaceRoot]) {
    const rel = path.relative(candidateWorkspace, absolute);
    if (isContainedRelative(rel)) {
      return {
        trustedRealRoot: realWorkspaceRoot,
        linkCheckRelative: rel,
        policyRelative: rel,
      };
    }
  }

  if (path.isAbsolute(input)) {
    for (const rawSessionDir of sessionArtifactDirs) {
      const normalizedSessionDir = path.resolve(rawSessionDir);
      const sessionLeaf = path.basename(normalizedSessionDir);
      const parentDir = path.dirname(normalizedSessionDir);
      let realParent: string;
      try {
        realParent = await realpath(parentDir);
      } catch {
        continue;
      }
      const realAnchorSessionDir = path.join(realParent, sessionLeaf);
      for (const candidateSessionDir of [normalizedSessionDir, realAnchorSessionDir]) {
        const rel = path.relative(candidateSessionDir, absolute);
        if (isContainedRelative(rel)) {
          // Keep `sessionLeaf` inside `linkCheckRelative` so a symlinked session folder is rejected.
          return {
            trustedRealRoot: realParent,
            linkCheckRelative: path.join(sessionLeaf, rel),
            policyRelative: rel,
          };
        }
      }
    }
  }

  throw new ArtifactError('文件超出当前工作目录。仅允许额外读取当前会话产物目录内的文件。');
}

/**
 * Snapshot a working-directory artifact or a file in the active session's artifact directory.
 * Consumers: `im-mcp.service.ts` and `im-mcp.test.ts`.
 */
export async function readImArtifact(
  root: string, input: string, kind: typeof kinds[number], maxBytes = defaultMaxBytes, sessionArtifactDirs: string[] = [],
): Promise<Attachment> {
  const filename = path.basename(path.resolve(root, input));
  const anchor = await resolveAllowedArtifactAnchor(root, input, sessionArtifactDirs);
  if (!anchor.policyRelative || anchor.policyRelative.split(path.sep).some(part =>
    /[\\:\x00-\x1f]/u.test(part) || /^(?:\.git|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.cloudcli|\.codex|\.claude|\.gemini|\.config)$/i.test(part)
    || /^\.?(?:env|npmrc|netrc|pypirc|git-credentials|credentials?|secrets?|id_rsa|id_ed25519|id_ecdsa)(?:\.|$)/i.test(part))
    || /\.(pem|key|p12|pfx|sqlite|db|env)$/i.test(filename)) {
    throw new ArtifactError('该路径或文件名属于敏感文件保护范围，不能发送。');
  }
  const target = path.join(anchor.trustedRealRoot, anchor.linkCheckRelative);
  if (await realpath(target) !== target) throw new ArtifactError('路径包含链接，不能发送。');
  const handle = await open(target,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const current = await lstat(target);
    if (!stat.size || stat.size > maxBytes) throw new ArtifactError('文件为空或超过单件限制 ' + (maxBytes / 1024 / 1024) + ' MiB。');
    if (!stat.isFile() || stat.nlink !== 1
      || current.ino !== stat.ino || current.dev !== stat.dev || await realpath(target) !== target) {
      throw new ArtifactError('仅可发送普通文件，拒绝链接或读取时被替换的文件。');
    }
    const bytes = Buffer.alloc(stat.size);
    if ((await handle.read(bytes)).bytesRead !== stat.size) throw new Error('Incomplete IM artifact');
    let mimeType = 'application/octet-stream';
    if (kind === 'image') {
      const { default: sharp } = await import('sharp');
      const { format } = await sharp(bytes).metadata().catch(() => {
        throw new ArtifactError('无法识别图片格式，请检查图片是否完整。');
      });
      if (format && ['png','jpeg','webp','gif'].includes(format)) mimeType = 'image/' + format;
    } else if (kind === 'video' && /\.mp4$/i.test(filename) && hasMp4Video(bytes)) {
      mimeType = 'video/mp4';
    }
    return {kind, filename, mimeType, data:bytes.toString('base64')};
  } finally {
    await handle.close();
  }
}

/**
 * IM dispatcher binds one active turn. The HTTP descriptor stays stable across resident turns.
 * Consumers: `im-dispatcher.service.ts` and `im-mcp.test.ts`.
 */
export function createImMcp() {
  const key = randomBytes(32);
  const active = new Map<string,Turn>();
  const router = express.Router();
  router.post('/', async (req,res) => {
    if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
      || !['localhost','127.0.0.1','[::1]'].includes(req.hostname)
      || Object.keys(req.headers).some(name => /^(origin$|forwarded$|x-forwarded-|cf-connecting-ip$|sec-fetch-site$)/i.test(name))) {
      res.sendStatus(403);
      return;
    }
    const bearer = req.headers.authorization ?? '';
    const turn = active.get(bearer);
    if (!turn || !turn.authorized()) {
      res.sendStatus(403);
      return;
    }
    const server = new McpServer({name:'cloudcli-im',version:'1.0.0'});
    const result = (text: string, isError = false) => ({isError,content:[{type:'text' as const,text}]});
    const send = (text: string, attachment?: Attachment) => {
      // A slow file read can finish after this turn closed, even during a later turn.
      if (active.get(bearer) !== turn || !turn.authorized()) return result('当前 IM 回合已失效。',true);
      try {
        turn.enqueue(text,attachment);
        return result('已加入当前对话的发送队列，尚未确认送达。请勿重复发送。');
      } catch {
        console.warn('[IM] Tool outbox enqueue failed or exceeded the turn budget.');
        return result('无法加入发送队列，请检查本轮发送限额。',true);
      }
    };
    const maxBytes = turn.transport?.maxFileBytes ?? defaultMaxBytes;
    server.registerTool('cloudcli-im-capabilities',{
      description:'查询当前 IM 对话的附件发送方式、上传授权和限制。',inputSchema:z.object({}).strict(),
    },async () => {
      const scope = await turn.transport?.probeUploadScope?.() ?? 'unknown';
      if (active.get(bearer) !== turn || !turn.authorized()) return result('当前 IM 回合已失效。',true);
      const media = scope === 'missing' ? undefined : turn.transport?.media;
      const uploadScopeName = getImPlatformDriver(turn.platform)?.capabilities.uploadScopeName;
      return result(JSON.stringify({
        platform:turn.platform,
        ...Object.fromEntries(kinds.map(kind=>[kind,media?.[kind] ?? media?.file ?? 'text'])),
        maxBytes,maxFiles:8,maxTotalBytes:32 * 1024 * 1024,text:true,
        ...(media?.image === 'native' ? {imageFormats:turn.transport?.imageFormats} : {}),
        ...(media?.video === 'native' ? {videoFormats:turn.transport?.videoFormats} : {}),
        ...(uploadScopeName ? {uploadScope:uploadScopeName,uploadScopeStatus:scope} : {}),
      }));
    });
    server.registerTool('cloudcli-im-send-message',{
      description:'立即向当前 IM 对话发送额外通知。普通最终回复自动发送，无需调用。',
      inputSchema:z.object({text:z.string().trim().min(1).max(3500)}).strict(),
    },async ({text}) => send(text));
    for (const kind of kinds) {
      const label = {image:'图片',file:'文件',voice:'语音（音频附件）',video:'视频（优先 MP4）'}[kind];
      server.registerTool('cloudcli-im-send-' + kind,{
        description:'用户要求交付时，将当前工作目录内的' + label + '发送到当前 IM 对话。允许 .bot/tmp/ 等隐藏目录。'
          + (turn.hasSessionArtifactDirs ? '当前会话产物目录内的文件可直接使用原始绝对路径，无需复制。' : '')
          + '单件最多 ' + (maxBytes / 1024 / 1024) + ' MiB。禁止发送凭据或私密文件。',
        inputSchema:z.object({path:z.string().min(1).max(4096),caption:z.string().trim().max(1000).optional()}).strict(),
      },async args => {
        try {
          const artifact = await readImArtifact(turn.root,args.path,kind,maxBytes,turn.sessionArtifactDirs());
          return send(args.caption ?? '',artifact);
        } catch (error) {
          if (error instanceof ArtifactError) return result(error.message,true);
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') return result('附件不存在，请核对文件名和当前工作目录。',true);
          if (code === 'EACCES' || code === 'EPERM') return result('CloudCLI 没有权限读取该附件。',true);
          console.warn('[IM] Artifact read failed.');
          return result('读取附件失败，请检查文件是否可读。',true);
        }
      });
    }
    try {
      const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.once('close',() => void server.close().catch(() => console.warn('[IM] MCP transport close failed.')));
      await server.connect(transport);
      await transport.handleRequest(req,res,req.body);
    } catch {
      console.warn('[IM] MCP transport failed.');
      if (!res.headersSent) res.sendStatus(503);
    }
  });
  router.all('/',(_req,res) => res.sendStatus(405));
  return {
    router,
    bind(sessionId: string,port: number,turn: Turn) {
      const bearer = 'Bearer ' + createHmac('sha256',key).update(sessionId).digest('hex');
      const descriptor: SessionDynamicMcpServer = {
        type:'http',name:'cloudcli-im',isolation:'session',alwaysLoad:true,
        url:'http://127.0.0.1:' + port + '/mcp/im',
        headers:{Authorization:bearer},
      };
      active.set(bearer,turn);
      return {descriptor,close() { if (active.get(bearer) === turn) active.delete(bearer); }};
    },
  };
}
