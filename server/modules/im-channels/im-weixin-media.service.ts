import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OrderedInputPart, WeixinBatchInbox, WeixinInboundBatch } from '@azrael/chat-adapter-weixin';

import { getGlobalImageAssetsDir, type ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import { sanitizeStorageFileName } from '@/shared/utils.js';

import { splitReadableMessage } from './im-message-segments.js';
import { transcribeWeixinVoice } from './im-weixin-voice.service.js';

type StagedFile = { filename: string; data: string; mimeType: string };

const fileLimit = 8 * 1024 * 1024;
const limits = { min: 200, target: 600, max: 1000 };
const longReplyThreshold = 4000;

/** Convert authorized batch parts to the attachment descriptors used by the chat runtime. */
export async function readWeixinBatch(batch: WeixinInboundBatch, inbox: WeixinBatchInbox) {
  const attachments: ChatAttachmentDescriptor[] = [];
  const lines: string[] = [];
  let localVoice = false;
  for (const event of batch.events) {
    if (event.issue || event.attachments.some(a => a.status !== 'stored')) lines.push('[部分微信附件无法读取]');
    for (const part of event.parts) {
      if (part.type === 'text') {
        lines.push(part.text);
        continue;
      }
      const item = event.attachments.find(a => a.index === part.index);
      if (!item?.ref) continue;
      const ref = item.ref;
      if (item.type === 'audio') {
        if (event.text.trim()) continue;
        const transcript = await transcribeWeixinVoice([{
          type: 'audio', mimeType: item.mimeType, fetchData: () => inbox.readAttachment(batch.threadId, ref),
        }]);
        if (transcript) {
          localVoice = true;
          lines.push(transcript);
        }
        continue;
      }
      if (item.type !== 'image' && item.type !== 'file') continue;
      const bytes = await inbox.readAttachment(batch.threadId, ref);
      const directory = getGlobalImageAssetsDir();
      await mkdir(directory, {recursive:true, mode:0o700});
      let name = sanitizeStorageFileName(item.name).slice(-120) || 'attachment.bin';
      let mimeType = item.mimeType;
      if (item.type === 'image' || /\.(?:png|jpe?g|gif|webp)$/i.test(name)) {
        const {default: sharp} = await import('sharp');
        try {
          const {format} = await sharp(bytes).metadata();
          if (!format || !['jpeg','png','webp','gif'].includes(format)) throw new Error('Unsupported image');
          mimeType = 'image/' + format;
          name = 'image.' + format;
        } catch {
          console.warn('[IM] Weixin image could not be identified.');
          lines.push('[微信图片无法识别]');
          continue;
        }
      }
      const file = path.join(directory, randomUUID() + '-' + name);
      await writeFile(file, bytes, {flag:'wx', mode:0o600});
      attachments.push({path:file, name:item.name, mimeType, size:bytes.length});
      lines.push('[' + (item.type === 'image' ? '图片' : '文件') + ' ' + attachments.length + ']');
    }
  }
  return {text:lines.join('\n').trim(), attachments, source:localVoice ? 'local_asr' : 'weixin_text'};
}

/** Dispatcher gives only this turn a fresh staging directory. Never parse paths from model output. */
export async function createWeixinDelivery() {
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudcli-weixin-'));
  const identity = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  return {
    instruction: '微信交付目录（仅本轮有效）' + directory +
      '\n仅在用户要求交付文件或图片时，将生成的成品直接放入该目录，系统会自动发送。不要放入凭据、私密文件或链接。\n\n',
    async collect() {
      const files: StagedFile[] = [];
      let total = 0;
      const entries = await readdir(directory, {withFileTypes:true});
      if (entries.length > 8) throw new Error('Too many Weixin files');
      for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || entry.name.startsWith('.') || /[\\\x00-\x1f]/u.test(entry.name)) throw new Error('Invalid Weixin file');
        const handle = await open(path.join(directory, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await handle.stat();
          const original = await identity.stat();
          const current = await lstat(directory);
          if (!current.isDirectory() || original.ino !== current.ino || original.dev !== current.dev
            || !info.isFile() || info.nlink !== 1 || !info.size || info.size > fileLimit || total + info.size > 32 * 1024 * 1024) {
            throw new Error('Invalid Weixin delivery');
          }
          const data = Buffer.alloc(info.size);
          const {bytesRead} = await handle.read(data);
          if (bytesRead !== info.size) throw new Error('Incomplete Weixin file');
          total += info.size;
          const ext = path.extname(entry.name).toLowerCase();
          const mimeType = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
            : ext === '.webp' ? 'image/webp' : 'application/octet-stream';
          files.push({filename:entry.name, data:data.toString('base64'), mimeType});
        } finally {
          await handle.close();
        }
      }
      return files;
    },
    async close() {
      await identity.close();
      await rm(directory, {recursive:true, force:true});
    },
  };
}

/** Build the immutable ordered plan used by the Weixin transport, including any full Markdown reply. */
export function weixinReplyParts(markdown: string, render: (text:string) => string, snapshot?: string): OrderedInputPart[] {
  const files: StagedFile[] = snapshot ? JSON.parse(snapshot) : [];
  // The SDK strips Markdown list markers. Use plain-text bullets and numbers instead.
  const renderProse = (source: string) => render(source
    .replace(/^( *)[-*+] +/gm, '$1• ')
    .replace(/^( *)(\d+)[.)] +/gm, '$1$2、'));
  const long = markdown.length > longReplyThreshold;
  const parts: OrderedInputPart[] = [];
  if (long) {
    const excerpt = Array.from(markdown.slice(0, 2000)).slice(0, 1000).join('');
    const preview = splitReadableMessage(excerpt, { ...limits, max: 960 }, renderProse)[0] ?? '';
    const data = Buffer.from(markdown);
    const fits = data.length <= fileLimit && files.length < 8 &&
      files.reduce((n,f) => n + Buffer.byteLength(f.data, 'base64'), data.length) <= 32 * 1024 * 1024;
    parts.push({text: preview + (fits ? '\n…完整回复见 message.md' : '\n…附件超限，请在 CloudCLI 查看全文。')});
    if (fits) parts.push({file:{filename:'message.md',mimeType:'text/markdown',data}});
  } else {
    for (const chunk of splitReadableMessage(markdown, limits, renderProse)) {
      parts.push({text: chunk});
    }
  }
  for (const file of files) parts.push({file:{...file, data:Buffer.from(file.data,'base64')}});
  return parts;
}
