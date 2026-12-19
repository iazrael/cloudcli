import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { useSignedMedia } from '@/shared/hooks/useSignedMedia';
import { ImageViewerModalShell, UnifiedImageViewer } from '@/shared/ui';
import { formatViewerDisplayPath } from '@/shared/utils';
import type { FileTreeImageSelection } from '@/shared/types';

type ImageViewerProps = {
  file: FileTreeImageSelection;
  onClose: () => void;
};

/** Rendered by FileTree to preview an image file picked in the tree using UnifiedImageViewer. */
export default function ImageViewer({ file, onClose }: ImageViewerProps) {
  const { t } = useTranslation();
  const signed = useSignedMedia({ kind: 'project', projectId: file.projectId, path: file.path }, { eager: true });
  const imageUrl = signed.url;
  const error = signed.error ? '无法加载图片' : null;
  const loading = !imageUrl && !error;
  const displayPath = formatViewerDisplayPath(file.path, file.projectPath);

  if (!loading && imageUrl) {
    return (
      <UnifiedImageViewer
        src={imageUrl}
        alt={file.name}
        title={file.name}
        downloadSource={signed.source} resolveSrc={signed.ensureFresh} onImageError={signed.onError} onImageLoad={signed.onLoad}
        filePath={file.path}
        projectPath={file.projectPath}
        onClose={onClose}
      />
    );
  }

  // Loading or Error fallback overlay reusing the shared theme-aware image viewer modal shell.
  return (
    <ImageViewerModalShell ariaLabel={file.name} onClose={onClose}>
      <header className="flex flex-shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-gray-900 dark:text-white">{file.name}</h2>
          <p className="truncate font-mono text-xs text-gray-500 dark:text-gray-400" title={file.path}>{displayPath}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex items-center justify-center rounded-md p-1.5 text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white"
          title="关闭"
          aria-label="关闭"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>

      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-muted/30 p-4 text-center text-muted-foreground">
        {loading ? (
          <>
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-foreground" />
            <p className="text-sm font-medium">正在加载图片...</p>
          </>
        ) : (
          <>
            <p className="text-sm text-red-500 dark:text-red-400">{error || '无法加载图片'}</p>
            <button type="button" onClick={signed.retry}>{t('common:buttons.retry')}</button>
            <p className="max-w-md break-all font-mono text-xs text-muted-foreground">{file.path}</p>
          </>
        )}
      </div>
    </ImageViewerModalShell>
  );
}
