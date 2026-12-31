import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { OrderedInputPart, WeixinBatchInbox, WeixinInboundBatch } from '@azrael/chat-adapter-weixin';

import { getGlobalImageAssetsDir, type ChatAttachmentDescriptor } from '@/shared/index.js';
import { sanitizeStorageFileName } from '@/shared/utils.js';

import { splitReadableMessage } from './im-message-segments.js';
import { transcribeWeixinVoice } from './im-weixin-voice.service.js';

type StagedFile = { filename: string; data: string; mimeType: string };

const fileLimit = 8 * 1024 * 1024;
const limits = { min: 200, target: 600, max: 1000 };
const longReplyThreshold = 4000;

/**
 * Convert authorized batch parts to the attachment descriptors used by the chat runtime.
 * Consumers: `im-weixin-transport.service.ts` and `im-weixin-media.test.ts`.
 */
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

/**
 * Build the immutable ordered plan used by the Weixin transport, including any full Markdown reply.
 * Consumers: `im-weixin-transport.service.ts` and `im-weixin-media.test.ts`.
 */
export function weixinReplyParts(
  markdown: string,
  render: (text: string) => string,
  attachments?: readonly StagedFile[],
): OrderedInputPart[] {
  const files: readonly StagedFile[] = attachments ?? [];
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
  for (const {filename,mimeType,data} of files) parts.push({file:{filename,mimeType,data:Buffer.from(data,'base64')}});
  return parts;
}
