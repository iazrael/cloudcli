import { useTranslation } from 'react-i18next';
import { Check, Copy, Download, Loader2 } from 'lucide-react';
import { useContext, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';

import { DownloadContext } from '@/shared/context/DownloadContext';
import { copyTextToClipboard, saveOrShareBlob } from '@/shared/utils';
import { useSignedMedia } from '@/shared/hooks/useSignedMedia';
import { authenticatedFetch } from '@/shared/api';
import type { CodeEditorFile, PreviewKind } from '@/shared/types';
import { getPreviewMimeType } from '@/modules/code-editor/utils/previewableFile';
import CodeEditorImageViewer, {
  MAX_SCALE,
  MIN_SCALE,
  type ImageViewerHandle,
} from '@/modules/code-editor/CodeEditorImageViewer';
import type { PdfPageInfo, PdfViewerHandle } from '@/modules/code-editor/CodeEditorPdfViewer';

// pdf.js 体量大：viewer（含 worker）只在真正打开 PDF 时才动态加载；
// 类型走 import type，不会把 pdf.js 拉进主包。
const CodeEditorPdfViewer = lazy(() => import('@/modules/code-editor/CodeEditorPdfViewer'));

type CodeEditorMediaPreviewProps = {
  file: CodeEditorFile;
  kind: PreviewKind;
  // DB projectId used to build the raw-content URL; falls back to projectPath
  // for older callers, mirroring useCodeEditorDocument.
  projectId?: string;
  isSidebar: boolean;
  isFullscreen: boolean;
  onClose: () => void;
  onToggleFullscreen: () => void;
  labels: {
    loading: string;
    error: string;
    openInNewTab: string;
    fullscreen: string;
    exitFullscreen: string;
    close: string;
    copyPath: string;
    pathCopied: string;
    download: string;
    downloadFailed: string;
    downloading: string;
    zoomIn?: string;
    zoomOut?: string;
    resetZoom?: string;
    prevPage?: string;
    nextPage?: string;
  };
};

// Reject a "PDF" whose bytes aren't actually a PDF, so a mislabeled HTML/SVG
// file fails fast with the standard error instead of a pdf.js parse error.
const PDF_HEADER_SCAN_BYTES = 1024;

const looksLikePdf = async (blob: Blob): Promise<boolean> => {
  const header = await blob.slice(0, PDF_HEADER_SCAN_BYTES).arrayBuffer();
  // PDFs must contain the "%PDF-" marker at the very start of the file.
  return new TextDecoder('latin1').decode(header).includes('%PDF-');
};

/** Rendered by CodeEditor inside the code-editor module to preview image, audio, video and PDF files instead of opening them as text. */
export default function CodeEditorMediaPreview({
  file,
  kind,
  projectId,
  isSidebar,
  isFullscreen,
  onClose,
  onToggleFullscreen,
  labels,
}: CodeEditorMediaPreviewProps) {
  const download = useContext(DownloadContext);
  const { t } = useTranslation();
  // PDF 仍使用校验后的 Blob URL（magic-byte 校验需要整文件）。
  const [url, setUrl] = useState<string | null>(null);
  // 保留 PDF 的传输和格式校验错误。
  const [error, setError] = useState<string | null>(null);
  // PDF 的加载生命周期独立于签名媒体请求。
  const [loading, setLoading] = useState(true);
  // Identifies which file the current `url` was loaded for. Rendering is gated on
  // this so a blob from a previously-opened file can never show under the new
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  /** Imperative ref to invoke zoomIn, zoomOut, and resetZoom on the child image viewer. */
  const imageViewerRef = useRef<ImageViewerHandle | null>(null);

  /** Imperative ref to jump pages on the lazy-loaded PDF viewer. */
  const pdfViewerRef = useRef<PdfViewerHandle | null>(null);

  /** Current image zoom multiplier displayed in the header percentage badge. */
  const [imageScale, setImageScale] = useState<number>(1);

  const isExternal = Boolean(file.isReadOnlyExternal);
  const sourceKey = `${isExternal ? 'external' : (projectId ?? '')}:${file.path}:${kind}`;

  // 当前 PDF 页码（viewer 上报）；null 表示文档尚未解析完成，工具栏不显示页码。
  // 旧文件的页码无需手动清零：currentUrl 被 loadedKey 门控，加载新文件时它为
  // null，工具栏页码随之隐藏；viewer 卸载时也会上报 null。
  const [pdfPage, setPdfPage] = useState<PdfPageInfo | null>(null);
  // 回调身份保持稳定，避免 viewer 因 props 变化重新加载文档。
  const handlePdfPageInfo = useCallback((info: PdfPageInfo | null) => setPdfPage(info), []);

  // 音视频路径行的复制反馈按文件路径区分，切换文件后自动失效；2 秒后恢复图标。
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
  }, []);
  const handleCopyPath = async () => {
    if (!(await copyTextToClipboard(file.path))) return;
    setCopiedPath(file.path);
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    copyResetTimerRef.current = setTimeout(() => setCopiedPath(null), 2000);
  };

  // 音视频下载在途标记：防止重复点击，按钮置灰。
  const [isDownloadingMedia, setIsDownloadingMedia] = useState(false);
  // 音视频下载失败提示（预览体顶部一行）；再次点击下载时清除。
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // 图片、音频、视频都走签名 URL 由浏览器直接加载字节（音视频因此能边下边播，
  // 进度条 seek 由服务端 Range/206 支撑）；PDF 仍 fetch 整文件 blob 做 magic-byte 校验。
  const usesSignedUrl = kind === 'image' || kind === 'audio' || kind === 'video';
  const signed = useSignedMedia(usesSignedUrl ? isExternal
    ? { kind: 'external', path: file.path, ...(projectId ? { projectId } : {}) }
    : projectId ? { kind: 'project', projectId, path: file.path } : null : null, { eager: true });

  useEffect(() => {
    if (usesSignedUrl) return;
    if (!isExternal && !projectId) {
      setUrl(null);
      setLoadedKey(null);
      setError(labels.error);
      setLoading(false);
      return;
    }

    let objectUrl: string | null = null;
    const controller = new AbortController();

    const loadMedia = async () => {
      try {
        setLoading(true);
        setError(null);
        setUrl(null);

        // The content endpoint requires the auth header, so we fetch the bytes
        // ourselves and hand the PDF element chain a blob URL instead of a bare src.
        const contentUrl = isExternal
          ? `/api/file-tree/external-file/content?path=${encodeURIComponent(file.path)}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`
          : `/api/file-tree/projects/${projectId}/files/content?path=${encodeURIComponent(file.path)}`;
        const response = await authenticatedFetch(contentUrl, { signal: controller.signal });

        if (!response.ok) {
          throw new Error(`Request failed with status ${response.status}`);
        }

        const blob = await response.blob();

        // Pick the MIME type to expose to the browser. Preserve a valid
        // Content-Type from the server, but supply an extension-specific
        // default when it is missing or generic (application/octet-stream),
        // otherwise formats like svg won't render. Videos and audio load via
        // signed URLs, so only PDF bytes ever reach this blob path.
        const fallbackMime = getPreviewMimeType(file.name);
        const isGenericType = !blob.type || blob.type === 'application/octet-stream';
        let outType = isGenericType ? (fallbackMime ?? blob.type) : blob.type;

        if (kind === 'pdf') {
          // The PDF renders in a same-origin <iframe>, so verify the bytes are
          // really a PDF and pin the type to application/pdf. That forces the
          // browser's PDF handler and prevents a mislabeled HTML/SVG file from
          // executing scripts in the app's origin.
          if (!(await looksLikePdf(blob))) {
            throw new Error('File is not a valid PDF');
          }
          outType = 'application/pdf';
        }

        const typed = outType && outType !== blob.type ? new Blob([blob], { type: outType }) : blob;
        objectUrl = URL.createObjectURL(typed);

        // The cleanup may have already run (deps changed during an await), in
        // which case it revoked nothing because objectUrl was still null. Don't
        // publish a URL the cleanup will never revoke — drop it ourselves.
        if (controller.signal.aborted) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
          return;
        }

        setUrl(objectUrl);
        setLoadedKey(sourceKey);
      } catch (loadError: unknown) {
        if (loadError instanceof Error && loadError.name === 'AbortError') {
          return;
        }
        console.error('Error loading preview:', loadError);
        setError(labels.error);
      } finally {
        setLoading(false);
      }
    };

    loadMedia();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [file.path, file.name, projectId, kind, usesSignedUrl, sourceKey, labels.error]);

  // Only expose the blob once it matches the file currently being shown, so a
  // stale URL from the previous file is never rendered during a switch.
  const currentUrl = usesSignedUrl ? signed.url : url && loadedKey === sourceKey ? url : null;
  const currentError = usesSignedUrl ? (signed.error || (!isExternal && !projectId) ? labels.error : null) : error;
  const currentLoading = usesSignedUrl ? !currentUrl && !currentError : loading;

  // 工作区直接提交来源。仅独立渲染时续签预览票据并读取完整文件。
  const handleDownloadMedia = async () => {
    if (!currentUrl || isDownloadingMedia) return;
    if (download && signed.source) return download(signed.source, file.name);
    setIsDownloadingMedia(true);
    setDownloadError(null);
    try {
      const freshUrl = await signed.ensureFresh();
      if (!freshUrl) throw new Error('Signed media URL unavailable');
      // Plain fetch: the ticket itself is the credential, don't attach the app auth header.
      const response = await fetch(freshUrl, { referrerPolicy: 'no-referrer' });
      if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
      await saveOrShareBlob(await response.blob(), file.name);
    } catch (downloadFailure: unknown) {
      // Dismissing the share sheet is a normal outcome, not a failure.
      if (downloadFailure instanceof DOMException && downloadFailure.name === 'AbortError') return;
      console.error('[Media] Download failed:', downloadFailure);
      setDownloadError(labels.downloadFailed);
    } finally {
      setIsDownloadingMedia(false);
    }
  };

  // SVGs render safely inline via <img> (scripts don't execute there), but the
  // open-in-new-tab link is a top-level navigation. A blob URL inherits the
  // app's origin, so a user-controlled SVG with an embedded <script> would run
  // as same-origin script. Withhold the new-tab action for SVGs.
  const isSvg = getPreviewMimeType(file.name) === 'image/svg+xml';
  const canOpenInNewTab = Boolean(currentUrl) && !isSvg;

  // 路径与复制按钮放头部（与代码编辑器一致），反馈按文件路径区分，2 秒后恢复。
  const pathCopied = copiedPath === file.path;

  const renderMedia = () => {
    if (!currentUrl) return null;
    switch (kind) {
      case 'image':
        // 路径与复制已在头部：隐藏查看器 footer 的路径行，仅保留尺寸显示。
        return (
          <CodeEditorImageViewer
            src={currentUrl}
            alt={file.name}
            hideFooterPath
            viewerRef={imageViewerRef}
            onScaleChange={setImageScale}
            onError={signed.onError} onLoad={signed.onLoad}
          />
        );
      case 'pdf':
        // Rendered in-app by pdf.js: the browser's built-in viewer only shows the
        // first page of an iframe-embedded PDF under WebKit, so the other pages
        // would be unreachable there. Script execution stays prevented upstream
        // by validating the PDF magic bytes; pdf.js only parses bytes and never
        // executes anything in the app origin.
        return (
          <Suspense fallback={null}>
            <CodeEditorPdfViewer
              key={currentUrl}
              ref={pdfViewerRef}
              srcUrl={currentUrl}
              errorLabel={labels.error}
              onPageInfoChange={handlePdfPageInfo}
            />
          </Suspense>
        );
      case 'video':
        return (
          <video src={currentUrl} controls className="max-h-full max-w-full" autoPlay={false}>
            {labels.error}
          </video>
        );
      case 'audio':
        return (
          <audio src={currentUrl} controls className="w-full max-w-xl">
            {labels.error}
          </audio>
        );
      default:
        return null;
    }
  };

  const previewBody = (
    <div className={`relative flex min-h-0 w-full flex-1 flex-col items-center justify-center bg-muted/30 ${kind === 'image' ? 'overflow-hidden p-0' : 'p-2'}`}>
      {downloadError && (
        <p role="alert" className="absolute inset-x-0 top-2 z-10 px-4 text-center text-sm text-red-500 dark:text-red-400">
          {downloadError}
        </p>
      )}
      {currentLoading && (
        <div className="text-sm text-muted-foreground">{labels.loading}</div>
      )}

      {!currentLoading && currentUrl && renderMedia()}

      {!currentLoading && !currentUrl && (
        <div className="flex flex-col items-center gap-3 p-8 text-center text-muted-foreground">
          <p className="text-sm">{currentError || labels.error}</p>
          {usesSignedUrl && <button type="button" onClick={signed.retry}>{t('common:buttons.retry')}</button>}
          <p className="break-all text-xs">{file.path}</p>
        </div>
      )}
    </div>
  );

  const canZoomOut = imageScale > MIN_SCALE + 0.01;
  const canZoomIn = imageScale < MAX_SCALE - 0.01;

  const headerActions = (
    <div className="flex shrink-0 items-center gap-0.5">
      {kind === 'image' && currentUrl && (
        <>
          <button
            type="button"
            disabled={!canZoomOut}
            onClick={() => imageViewerRef.current?.zoomOut()}
            className={`flex items-center justify-center rounded-md p-1.5 ${
              canZoomOut
                ? 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white'
                : 'cursor-not-allowed text-gray-400 opacity-30 dark:text-gray-600'
            }`}
            aria-label={labels.zoomOut ?? 'Zoom out'}
            title={labels.zoomOut ?? 'Zoom out'}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <circle cx="11" cy="11" r="8" strokeWidth={2} />
              <path strokeLinecap="round" strokeWidth={2} d="M21 21l-4.35-4.35M8 11h6" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => imageViewerRef.current?.resetZoom()}
            className="rounded px-1.5 py-0.5 font-mono text-xs font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white"
            aria-label={labels.resetZoom ?? 'Reset zoom'}
            title={labels.resetZoom ?? 'Reset zoom'}
          >
            {Math.round(imageScale * 100)}%
          </button>
          <button
            type="button"
            disabled={!canZoomIn}
            onClick={() => imageViewerRef.current?.zoomIn()}
            className={`flex items-center justify-center rounded-md p-1.5 ${
              canZoomIn
                ? 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white'
                : 'cursor-not-allowed text-gray-400 opacity-30 dark:text-gray-600'
            }`}
            aria-label={labels.zoomIn ?? 'Zoom in'}
            title={labels.zoomIn ?? 'Zoom in'}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <circle cx="11" cy="11" r="8" strokeWidth={2} />
              <path strokeLinecap="round" strokeWidth={2} d="M21 21l-4.35-4.35M11 8v6M8 11h6" />
            </svg>
          </button>
          <div className="mx-1 h-3.5 w-px bg-border/60" />
        </>
      )}
      {kind === 'pdf' && currentUrl && pdfPage && (
        <>
          <button
            type="button"
            disabled={pdfPage.current <= 1}
            onClick={() => pdfViewerRef.current?.goToPage(pdfPage.current - 1)}
            className={`flex items-center justify-center rounded-md p-1.5 ${
              pdfPage.current > 1
                ? 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white'
                : 'cursor-not-allowed text-gray-400 opacity-30 dark:text-gray-600'
            }`}
            aria-label={labels.prevPage ?? 'Previous page'}
            title={labels.prevPage ?? 'Previous page'}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
            </svg>
          </button>
          <span className="rounded px-1.5 py-0.5 font-mono text-xs font-medium text-gray-600 dark:text-gray-400">
            {pdfPage.current} / {pdfPage.total}
          </span>
          <button
            type="button"
            disabled={pdfPage.current >= pdfPage.total}
            onClick={() => pdfViewerRef.current?.goToPage(pdfPage.current + 1)}
            className={`flex items-center justify-center rounded-md p-1.5 ${
              pdfPage.current < pdfPage.total
                ? 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white'
                : 'cursor-not-allowed text-gray-400 opacity-30 dark:text-gray-600'
            }`}
            aria-label={labels.nextPage ?? 'Next page'}
            title={labels.nextPage ?? 'Next page'}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <div className="mx-1 h-3.5 w-px bg-border/60" />
        </>
      )}
      {usesSignedUrl && currentUrl && (
        <button
          type="button"
          onClick={() => void handleDownloadMedia()}
          disabled={isDownloadingMedia}
          className="flex items-center justify-center rounded-md p-1.5 text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white disabled:cursor-wait disabled:opacity-40"
          aria-label={isDownloadingMedia ? labels.downloading : labels.download}
          title={isDownloadingMedia ? labels.downloading : labels.download}
        >
          {isDownloadingMedia ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
        </button>
      )}
      {canOpenInNewTab && currentUrl && (
        <a
          href={currentUrl}
          onClick={(event) => {
            if (kind !== 'image') return;
            event.preventDefault();
            // 同步打开空白页以保留浏览器的用户手势，再按需续签跳转。
            const popup = window.open('about:blank', '_blank');
            if (!popup) return;
            popup.opener = null;
            popup.document.title = labels.loading;
            void signed.ensureFresh().then((freshUrl) => {
              if (popup.closed) return;
              if (freshUrl) popup.location.replace(freshUrl);
              else popup.close();
            }).catch(() => {
              console.error('[Media] Unable to open image preview');
              if (!popup.closed) popup.close();
            });
          }}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center rounded-md p-1.5 text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white"
          aria-label={labels.openInNewTab}
          title={labels.openInNewTab}
        >
          <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
          </svg>
        </a>
      )}
      {!isSidebar && (
        <button
          type="button"
          onClick={onToggleFullscreen}
          className="flex items-center justify-center rounded-md p-1.5 text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white"
          aria-label={isFullscreen ? labels.exitFullscreen : labels.fullscreen}
          title={isFullscreen ? labels.exitFullscreen : labels.fullscreen}
        >
          {isFullscreen ? (
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 9V4.5M9 9H4.5M9 9L3.5 3.5M9 15v4.5M9 15H4.5M9 15l-5.5 5.5M15 9h4.5M15 9V4.5M15 9l5.5-5.5M15 15h4.5M15 15v4.5m0-4.5l5.5 5.5" />
            </svg>
          ) : (
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
            </svg>
          )}
        </button>
      )}
      <button
        type="button"
        onClick={onClose}
        className="flex items-center justify-center rounded-md p-1.5 text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white"
        aria-label={labels.close}
        title={labels.close}
      >
        <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  );

  // 头部与代码编辑器同构：文件名一行、truncate 路径 + 复制按钮一行。
  const header = (
    <div className="flex flex-shrink-0 items-center justify-between border-b border-border px-3 py-1.5">
      <div className="flex min-w-0 flex-1 shrink items-center gap-2">
        <div className="min-w-0 shrink">
          <h3 className="truncate text-sm font-medium text-gray-900 dark:text-white">{file.name}</h3>
          <div className="flex min-w-0 items-center gap-1">
            <p className="truncate text-xs text-gray-500 dark:text-gray-400" title={file.path}>{file.path}</p>
            <button
              type="button"
              onClick={() => void handleCopyPath()}
              className={`flex shrink-0 items-center justify-center rounded p-0.5 transition-colors ${
                pathCopied
                  ? 'text-green-600 dark:text-green-400'
                  : 'text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-500 dark:hover:bg-gray-800 dark:hover:text-gray-200'
              }`}
              aria-label={pathCopied ? labels.pathCopied : labels.copyPath}
              title={pathCopied ? labels.pathCopied : labels.copyPath}
            >
              {pathCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            </button>
          </div>
        </div>
      </div>
      {headerActions}
    </div>
  );

  if (isSidebar) {
    return (
      <div className="flex h-full w-full flex-col bg-background">
        {header}
        {previewBody}
      </div>
    );
  }

  const containerClassName = isFullscreen
    ? 'fixed inset-0 z-[9999] bg-background flex flex-col'
    : 'fixed inset-0 z-[9999] md:bg-black/50 md:flex md:items-center md:justify-center md:p-4';

  const innerClassName = isFullscreen
    ? 'bg-background flex flex-col w-full h-full'
    : 'bg-background shadow-2xl flex flex-col w-full h-full md:rounded-lg md:shadow-2xl md:w-full md:max-w-6xl md:h-[80vh] md:max-h-[80vh]';

  return (
    <div className={containerClassName}>
      <div className={innerClassName}>
        {header}
        {previewBody}
      </div>
    </div>
  );
}
