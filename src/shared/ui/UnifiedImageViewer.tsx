import { useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Check,
  Contrast,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Maximize2,
  Minimize2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

import { DownloadContext } from '@/modules/downloads';
import type { SignedMediaSource } from '@/shared/types';
import { copyTextToClipboard, isTopEscapeLayer, resolveImageDisplayPath, saveOrShareBlob } from '@/shared/utils';
import {
  ImageViewerSurface,
  MAX_SCALE,
  MIN_SCALE,
} from '@/shared/ui/ImageViewerSurface';
import type { ImageViewerHandle } from '@/shared/ui/ImageViewerSurface';

type UnifiedImageViewerLabels = {
  zoomIn?: string;
  zoomOut?: string;
  resetZoom?: string;
  toggleBackdrop?: string;
  download?: string;
  downloading?: string;
  downloadFailed?: string;
  openInNewTab?: string;
  fullscreen?: string;
  exitFullscreen?: string;
  close?: string;
  copyPath?: string;
  pathCopied?: string;
  loading?: string;
};

type UnifiedImageViewerProps = {
  src: string;
  alt?: string;
  title?: string;
  filePath?: string;
  onClose: () => void;
  /** Initial solid backing; omitted keeps transparent backing aligned with the active app theme. */
  defaultBackdrop?: 'dark' | 'light';
  /** Render inline inside a host pane (e.g. code-editor sidebar) instead of a body portal modal. */
  inline?: boolean;
  /** Optional controlled fullscreen state for hosts that share fullscreen across file types. */
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  labels?: UnifiedImageViewerLabels;
  downloadSource?: SignedMediaSource | null;
  resolveSrc?: () => Promise<string | null>;
  onImageError?: () => void;
  onImageLoad?: () => void;
};

// Markdown labels may be descriptions or full URLs rather than filenames.
function getDownloadFilename(src: string, label: string, filePath: string | undefined, mimeType: string): string {
  const url = new URL(src, window.location.href);
  let sourceName = /^https?:$/.test(url.protocol) ? url.pathname.split('/').pop() || '' : '';
  try {
    sourceName = decodeURIComponent(sourceName);
  } catch {
    // A literal '%' is valid in an image URL; retain its encoded name if decoding fails.
  }
  const name = filePath || (/^https?:\/\//i.test(label) ? sourceName : label) || sourceName || 'image';
  const basename = name.split(/[\\/]/).pop()?.replace(/[<>:"|?*\u0000-\u001f]/g, '_') || 'image';
  if (/\.[a-z0-9]+$/i.test(basename)) return basename;
  const subtype = mimeType.split(';')[0].split('/')[1];
  const extension = subtype === 'svg+xml' ? 'svg' : subtype === 'jpeg' ? 'jpg' : subtype;
  return extension && /^[a-z0-9]+$/i.test(extension) ? `${basename}.${extension}` : basename;
}

// Top-level navigation executes scripts inside same-origin SVG blobs and browsers block data: navigation.
function canSafelyOpenInNewTab(src: string, candidates: Array<string | undefined>): boolean {
  if (!src || /^data:/i.test(src)) return false;
  if (candidates.some((value) => value && /\.svgz?(?:[?#]|$)/i.test(value.trim()))) return false;
  try {
    const url = new URL(src, window.location.href);
    if (!/^https?:$|^blob:$/i.test(url.protocol)) return false;
    return !/\.svgz?$/i.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * Shared theme-aware image viewer used by chat, file-tree, code-editor, and downloads
 * with header path copy, pan/zoom controls, backdrop toggle, download, and safe new-tab open.
 */
export function UnifiedImageViewer({
  src,
  alt = 'Image Preview',
  title,
  filePath,
  onClose,
  defaultBackdrop,
  inline = false,
  isFullscreen,
  onToggleFullscreen,
  labels,
  downloadSource,
  resolveSrc,
  onImageError,
  onImageLoad,
}: UnifiedImageViewerProps) {
  const { t } = useTranslation('common');
  const download = useContext(DownloadContext);

  /** Current zoom scale displayed in the header percentage button. */
  const [scale, setScale] = useState<number>(1);

  /** Prevent repeated clicks while image bytes are handed to the browser or share sheet. */
  const [isDownloading, setIsDownloading] = useState(false);

  /** Keep download failures visible per image source without leaking across image switches. */
  const [downloadError, setDownloadError] = useState<{ src: string; message: string } | null>(null);

  /** Optional solid backing behind the image; undefined stays transparent against the theme canvas. */
  const [imageBackdrop, setImageBackdrop] = useState<'dark' | 'light' | undefined>(defaultBackdrop);

  /** Uncontrolled desktop modal fullscreen state when the host does not own it. */
  const [localFullscreen, setLocalFullscreen] = useState(false);

  /** Tracks copy outcome scoped to the active image source and displayed path. */
  const [copyResult, setCopyResult] = useState<{ key: string; copied: boolean } | null>(null);

  /** Imperative handle to trigger zoomIn, zoomOut, and resetZoom on the inner viewer. */
  const viewerRef = useRef<ImageViewerHandle | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveFullscreen = onToggleFullscreen ? Boolean(isFullscreen) : localFullscreen;
  const toggleFullscreen = onToggleFullscreen ?? (() => setLocalFullscreen((current) => !current));

  // 打开查看器可能晚于内嵌图片加载，新的读取按需续签。
  const initialResolver = useRef(resolveSrc);
  useEffect(() => { void initialResolver.current?.(); }, []);

  useEffect(() => () => {
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
  }, []);

  // Close on Escape key press in modal mode only; sidebar previews yield Escape to the host editor.
  useEffect(() => {
    if (inline) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTopEscapeLayer(dialogRef.current)) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [inline, onClose]);

  const canZoomOut = scale > MIN_SCALE + 0.01;
  const canZoomIn = scale < MAX_SCALE - 0.01;
  const displayPath = resolveImageDisplayPath(src, filePath);
  const displayName = title || (displayPath ? displayPath.split(/[\\/]/).pop() : undefined) || alt || 'Image Preview';
  const copyKey = `${src}:${displayPath ?? ''}`;
  const activeCopyResult = copyResult?.key === copyKey ? copyResult : null;
  const activeDownloadError = downloadError?.src === src ? downloadError.message : null;
  const pathCopied = activeCopyResult?.copied === true;
  const canOpenInNewTab = canSafelyOpenInNewTab(src, [filePath, title, alt]);

  const toggleBackdrop = () => {
    setImageBackdrop((current) => {
      if (current) return current === 'dark' ? 'light' : 'dark';
      // When starting transparent on the theme canvas, flip first to the opposite solid backing.
      return document.documentElement.classList.contains('dark') ? 'light' : 'dark';
    });
  };

  const handleCopyPath = async () => {
    if (!displayPath) return;
    const copied = await copyTextToClipboard(displayPath);
    setCopyResult({ key: copyKey, copied });
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    if (copied) {
      copyResetTimerRef.current = setTimeout(() => {
        setCopyResult((current) => (current?.key === copyKey && current.copied ? null : current));
      }, 2000);
    }
  };

  const downloadImage = async () => {
    if (isDownloading) return;
    if (download && downloadSource) {
      const path = downloadSource.kind === 'asset' ? downloadSource.filename : downloadSource.path;
      const original = downloadSource.kind === 'asset' && title && /\.[a-z0-9]+$/i.test(title) ? title : path;
      return download(downloadSource, original.split(/[\\/]/).pop() || displayName);
    }
    setIsDownloading(true);
    setDownloadError(null);
    try {
      // Read the original source; zoom/pan transforms must never affect saved bytes.
      // Plain fetch avoids sending app credentials to remote Markdown images.
      const downloadSrc = resolveSrc ? await resolveSrc() : src;
      if (!downloadSrc) throw new Error('Image URL unavailable');
      const response = await fetch(downloadSrc, { referrerPolicy: 'no-referrer' });
      if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
      const blob = await response.blob();
      const filename = getDownloadFilename(src, title || alt, filePath, blob.type);
      await saveOrShareBlob(blob, filename);
    } catch (error) {
      // Dismissing the native share sheet is a normal cancel, not a download error.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      console.error('Failed to download image:', error);
      setDownloadError({ src, message: labels?.downloadFailed ?? '图片下载失败，请重试；外链图片可能不允许下载。' });
    } finally {
      setIsDownloading(false);
    }
  };

  const handleOpenInNewTab = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!resolveSrc) return;
    event.preventDefault();
    // 同步打开空白页以保留浏览器的用户手势，再按需续签跳转。
    const popup = window.open('about:blank', '_blank');
    if (!popup) return;
    popup.opener = null;
    popup.document.title = labels?.loading ?? '正在加载图片...';
    void resolveSrc().then((freshUrl) => {
      if (popup.closed) return;
      if (freshUrl && canSafelyOpenInNewTab(freshUrl, [filePath, title, alt])) popup.location.replace(freshUrl);
      else popup.close();
    }).catch(() => {
      console.error('Failed to open image preview');
      if (!popup.closed) popup.close();
    });
  };

  const iconButtonClass =
    'flex items-center justify-center rounded-md p-1.5 text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white';
  const zoomButtonClass = (enabled: boolean) =>
    `flex items-center justify-center rounded-md p-1.5 ${
      enabled
        ? 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white'
        : 'cursor-not-allowed text-gray-400 opacity-30 dark:text-gray-600'
    }`;

  const copyButtonLabel = labels?.copyPath ?? t('fileOperations.copyPath', { defaultValue: '复制路径' });
  const copyButtonTitle = pathCopied
    ? (labels?.pathCopied ?? t('imageViewer.copied', { defaultValue: '路径已复制。' }))
    : copyButtonLabel;
  const toggleBackdropLabel = labels?.toggleBackdrop ?? t('imageViewer.toggleBackdrop', { defaultValue: '切换图片背景颜色' });
  const toggleBackdropTitle = labels?.toggleBackdrop ?? (
    imageBackdrop === 'light'
      ? t('imageViewer.switchToDarkBackdrop', { defaultValue: '切换为黑色背景' })
      : imageBackdrop === 'dark'
        ? t('imageViewer.switchToLightBackdrop', { defaultValue: '切换为白色背景' })
        : toggleBackdropLabel
  );
  const downloadLabel = isDownloading
    ? (labels?.downloading ?? '正在下载图片')
    : (labels?.download ?? '下载图片');
  const openLabel = labels?.openInNewTab ?? '在新标签页中打开';
  const fullscreenLabel = effectiveFullscreen
    ? (labels?.exitFullscreen ?? '退出全屏')
    : (labels?.fullscreen ?? '全屏');
  const closeLabel = labels?.close ?? '关闭图片预览';

  const viewerContent = (
    <>
      {/* Single-row editor-aligned header: filename + truncated path/copy on left, toolbar on right. */}
      <header className="flex flex-shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="flex min-w-0 flex-1 shrink items-center gap-2">
          <div className="min-w-0 shrink">
            <h2 className="truncate text-sm font-medium text-gray-900 dark:text-white" title={displayName}>
              {displayName}
            </h2>
            <div className="flex min-w-0 items-center gap-1">
              <p
                className="truncate font-mono text-xs text-gray-500 dark:text-gray-400"
                title={displayPath}
              >
                {displayPath || t('imageViewer.noPath', { defaultValue: '无文件路径' })}
              </p>
              {displayPath && (
                <button
                  type="button"
                  onClick={() => void handleCopyPath()}
                  className={`flex shrink-0 items-center justify-center rounded p-1 transition-colors ${
                    pathCopied
                      ? 'text-green-600 dark:text-green-400'
                      : 'text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-500 dark:hover:bg-gray-800 dark:hover:text-gray-200'
                  }`}
                  aria-label={copyButtonLabel}
                  title={copyButtonTitle}
                >
                  {pathCopied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={!canZoomOut}
            onClick={() => viewerRef.current?.zoomOut()}
            className={zoomButtonClass(canZoomOut)}
            title={labels?.zoomOut ?? '缩小'}
            aria-label={labels?.zoomOut ?? '缩小'}
          >
            <ZoomOut className="h-4 w-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => viewerRef.current?.resetZoom()}
            className="rounded px-1.5 py-0.5 font-mono text-xs font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white"
            title={labels?.resetZoom ?? '重置缩放 (100%)'}
            aria-label={labels?.resetZoom ?? '重置缩放'}
          >
            {Math.round(scale * 100)}%
          </button>

          <button
            type="button"
            disabled={!canZoomIn}
            onClick={() => viewerRef.current?.zoomIn()}
            className={zoomButtonClass(canZoomIn)}
            title={labels?.zoomIn ?? '放大'}
            aria-label={labels?.zoomIn ?? '放大'}
          >
            <ZoomIn className="h-4 w-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={toggleBackdrop}
            className={iconButtonClass}
            title={toggleBackdropTitle}
            aria-label={toggleBackdropLabel}
          >
            <Contrast className="h-4 w-4" aria-hidden="true" />
          </button>

          <div className="mx-1 h-3.5 w-px bg-border/60" />

          <button
            type="button"
            onClick={() => void downloadImage()}
            disabled={isDownloading}
            className={`${iconButtonClass} disabled:cursor-wait disabled:opacity-40`}
            title={downloadLabel}
            aria-label={downloadLabel}
          >
            {/* 拉取整图期间给"点了"的即时反馈；iOS 分享面板在 blob 就绪后弹出。 */}
            {isDownloading
              ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              : <Download className="h-4 w-4" aria-hidden="true" />}
          </button>

          {canOpenInNewTab && (
            <a
              href={src}
              onClick={handleOpenInNewTab}
              target="_blank"
              rel="noopener noreferrer"
              className={iconButtonClass}
              title={openLabel}
              aria-label={openLabel}
            >
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </a>
          )}

          {!inline && (
            <button
              type="button"
              onClick={toggleFullscreen}
              className={`${iconButtonClass} hidden md:flex`}
              title={fullscreenLabel}
              aria-label={fullscreenLabel}
            >
              {effectiveFullscreen
                ? <Minimize2 className="h-4 w-4" aria-hidden="true" />
                : <Maximize2 className="h-4 w-4" aria-hidden="true" />}
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            className={iconButtonClass}
            title={closeLabel}
            aria-label={closeLabel}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {activeCopyResult && (
        <p
          role="status"
          className={`shrink-0 border-b border-border px-3 py-1 text-center text-xs ${
            activeCopyResult.copied
              ? 'bg-muted/40 text-muted-foreground'
              : 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200'
          }`}
        >
          {activeCopyResult.copied
            ? (labels?.pathCopied ?? t('imageViewer.copied', { defaultValue: '路径已复制。' }))
            : (
              <>
                {t('imageViewer.copyFailed', { defaultValue: '复制失败，请选中上方路径手动复制。' })}
                {displayPath && (
                  <code className="ml-1 select-text break-all font-mono">{displayPath}</code>
                )}
              </>
            )}
        </p>
      )}

      {activeDownloadError && (
        <p role="alert" className="shrink-0 border-b border-border bg-red-50 px-3 py-1.5 text-center text-xs text-red-600 dark:bg-red-950/40 dark:text-red-300">
          {activeDownloadError}
        </p>
      )}

      {/* Main Image Body: path stays in the header; footer shows decoded dimensions only. */}
      <main className="relative flex min-h-0 w-full flex-1 flex-col items-center justify-center overflow-hidden bg-muted/30">
        <ImageViewerSurface
          src={src}
          filePath={displayPath}
          backdrop={imageBackdrop}
          hideFooterPath
          onError={onImageError}
          onLoad={onImageLoad}
          alt={displayName}
          viewerRef={viewerRef}
          onScaleChange={setScale}
        />
      </main>
    </>
  );

  if (inline) {
    return (
      <div className="flex h-full w-full flex-col bg-background">
        {viewerContent}
      </div>
    );
  }

  const containerClassName = effectiveFullscreen
    ? 'fixed inset-0 z-[9999] flex flex-col bg-background'
    : 'fixed inset-0 z-[9999] md:flex md:items-center md:justify-center md:bg-black/50 md:p-4';
  const innerClassName = effectiveFullscreen
    ? 'flex h-full w-full flex-col bg-background'
    : 'flex h-full w-full flex-col bg-background shadow-2xl md:h-[80vh] md:max-h-[80vh] md:w-full md:max-w-6xl md:rounded-lg';

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={displayName}
      className={containerClassName}
      onClick={(e) => {
        if (!effectiveFullscreen && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className={innerClassName}>
        {viewerContent}
      </div>
    </div>,
    document.body,
  );
}
