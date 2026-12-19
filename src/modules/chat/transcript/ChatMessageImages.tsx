import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useSignedMedia } from '@/shared/hooks/useSignedMedia';
import { UnifiedImageViewer } from '@/shared/ui';
import type { ChatImage } from '@/shared/types';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptRenderContext } from '@/modules/chat/context/TranscriptRenderContext';

type ChatMessageImagesProps = {
  images: ChatImage[];
  projectId?: string | null;
  /** Both are fixed thumbnails. `attachment` fills its square; `assistant` shows the whole image the engine made. */
  variant?: 'attachment' | 'assistant';
};

// 缩略图尺寸与图片无关，虚拟列表重新挂载这一行时高度不变。
const IMAGE_CLASS_NAMES = {
  attachment: 'h-28 w-28 object-cover',
  assistant: 'h-28 w-28 object-contain',
};
// 导出文件没有查看器，生成的图片无法点开，只能按阅读尺寸放在正文里。
const EXPORTED_ASSISTANT_IMAGE_CLASS_NAME = 'h-auto max-h-[32rem] w-auto max-w-full object-contain';

// 导出保留嵌入字节；交互式历史签发引用，JS 不读取图片字节。
function useChatImageSrc(image: ChatImage, projectId?: string | null) {
  const { isExporting, assetData } = useContext(TranscriptRenderContext);
  const storedDataPath = image.data?.startsWith('/api/assets/images/') ? image.data : null;
  const inlineData = (isExporting && assetData?.[image.path || storedDataPath || '']) || (storedDataPath ? null : image.data);
  const imagePath = image.path || storedDataPath;
  const signed = useSignedMedia(!inlineData && imagePath ? {
    kind: 'asset', filename: imagePath.split(/[\\/]/).pop() || '',
    ...(projectId ? { projectId, fallbackPath: imagePath } : {}),
  } : null);
  return { ...signed, src: inlineData || signed.url, failed: !inlineData && (Boolean(signed.error) || !imagePath) };
}

/**
 * Used by chat's ComposerAttachment to expand an attachment preview to full size
 * using the unified image viewer.
 */
export function ImageLightbox({ src, alt, filePath, onClose }: { src: string; alt: string; filePath?: string; onClose: () => void }) {
  const { projectPath } = useContext(MarkdownWorkspaceContext);
  return <UnifiedImageViewer src={src} alt={alt} title={alt} filePath={filePath} projectPath={projectPath} onClose={onClose} />;
}

/** 聊天时间线用此组件显示签名附件预览并打开统一查看器。 */
export function ChatMessageImage({ image, projectId, variant = 'attachment' }: { image: ChatImage; projectId?: string | null; variant?: ChatMessageImagesProps['variant'] }) {
  const { t } = useTranslation();
  const { isExporting } = useContext(TranscriptRenderContext);
  const { projectPath } = useContext(MarkdownWorkspaceContext);
  const { observe, ...signed } = useChatImageSrc(image, projectId);
  const { src, failed } = signed;
  // 展开由用户点击决定，与图片加载状态分开。
  const [expanded, setExpanded] = useState(false);
  const alt = image.name || 'Attached image';
  const imageClassName = isExporting && variant === 'assistant' ? EXPORTED_ASSISTANT_IMAGE_CLASS_NAME : IMAGE_CLASS_NAMES[variant];

  if (failed) {
    return (
      <div className="flex h-28 w-28 items-center justify-center rounded-xl border border-border/50 bg-muted px-2 text-center text-[10px] text-muted-foreground">
        <span>{alt}</span>
        {signed.error && <button type="button" onClick={signed.retry}>{t('common:buttons.retry')}</button>}
      </div>
    );
  }

  if (!src) {
    return <div ref={observe} className="h-28 w-28 animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }

  return (
    <>
      <button
        ref={observe}
        type="button"
        onClick={() => setExpanded(true)}
        aria-label={t('chat:misc.expandImage', { name: alt })}
        className="block overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60"
      >
        <img
          loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={signed.onLoad} onError={signed.onError}
          src={src}
          alt={alt}
          className={`${imageClassName} cursor-zoom-in transition-transform duration-200 hover:scale-105`}
        />
      </button>
      {expanded && (
        <UnifiedImageViewer
          src={src}
          alt={alt}
          title={alt}
          downloadSource={signed.source} resolveSrc={image.data && !image.data.startsWith('/api/') ? undefined : signed.ensureFresh}
          onImageError={signed.onError} onImageLoad={signed.onLoad}
          filePath={image.path || (image.data?.startsWith('/api/assets/images/') ? image.data : undefined)}
          projectPath={projectPath}
          onClose={() => setExpanded(false)}
        />
      )}
    </>
  );
}

/**
 * Image attachments for a user turn, rendered claude.ai-style: standalone
 * rounded square cards shown above the message bubble. Each thumbnail
 * expands to a fullscreen lightbox on click.
 *
 * Rendered by chat's MessageComponent for the images attached to a user turn
 * and, as the `assistant` variant, as the same card for images an engine generated.
 */
export default function ChatMessageImages({ images, projectId, variant = 'attachment' }: ChatMessageImagesProps) {
  if (!images || images.length === 0) {
    return null;
  }

  return (
    <div className={`flex flex-wrap gap-2 ${variant === 'assistant' ? 'mt-2 justify-start' : 'justify-end'}`}>
      {images.map((image, index) => (
        <ChatMessageImage key={image.path || image.name || index} image={image} projectId={projectId} variant={variant} />
      ))}
    </div>
  );
}
