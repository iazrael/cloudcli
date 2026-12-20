import { EditorView } from '@codemirror/view';
import { unifiedMergeView } from '@codemirror/merge';
import type { Extension } from '@codemirror/state';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { usePaletteOps } from '@/modules/command-palette';
import { useTheme } from '@/shared/context/ThemeContext';
import { useConfirmDialog } from '@/shared/ui';
import { useCodeEditorDocument } from '@/modules/code-editor/hooks/useCodeEditorDocument';
import { useCodeEditorSettings } from '@/modules/code-editor/hooks/useCodeEditorSettings';
import { useEditorKeyboardShortcuts } from '@/modules/code-editor/hooks/useEditorKeyboardShortcuts';
import type { CodeEditorFile, CodeEditorGotoTarget, MarkdownImageContext } from '@/shared/types';
import { createMinimapExtension, createScrollToFirstChunkExtension, getLanguageExtensions } from '@/modules/code-editor/utils/editorExtensions';
import { imageBaseDirFromFilePath } from '@/modules/code-editor/utils/markdownImagePath';
import { getEditorStyles } from '@/modules/code-editor/utils/editorStyles';
import { createEditorToolbarPanelExtension } from '@/modules/code-editor/utils/editorToolbarPanel';
import CodeEditorFooter from '@/modules/code-editor/CodeEditorFooter';
import CodeEditorHeader from '@/modules/code-editor/CodeEditorHeader';
import CodeEditorLoadingState from '@/modules/code-editor/CodeEditorLoadingState';
import CodeEditorSurface from '@/modules/code-editor/CodeEditorSurface';
import CodeEditorBinaryFile from '@/modules/code-editor/CodeEditorBinaryFile';
import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';

type CodeEditorProps = {
  file: CodeEditorFile;
  onClose: () => void;
  // Reports whether the buffer differs from the file on disk, so the owner can
  // guard replacing this editor with another file the same way closing is.
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  projectPath?: string;
  isSidebar?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (() => void) | null;
  onPopOut?: (() => void) | null;
};

/** Rendered by the code-editor module's own EditorSidebar, and re-exported on the module barrel, as the full CodeMirror editor for one open file. */
export default function CodeEditor({
  file,
  onClose,
  onUnsavedChangesChange,
  projectPath,
  isSidebar = false,
  isExpanded = false,
  onToggleExpand = null,
  onPopOut = null,
}: CodeEditorProps) {
  const { t } = useTranslation('codeEditor');
  const paletteOps = usePaletteOps();
  // In-app replacement for window.confirm when closing would drop unsaved
  // edits; `dialog` renders at every return path of this component.
  const { confirm, dialog } = useConfirmDialog();
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showDiff, setShowDiff] = useState(Boolean(file.diffInfo));
  const [markdownPreview, setMarkdownPreview] = useState(false);

  // The code editor follows the app-wide theme; it has no theme of its own.
  const { isDarkMode } = useTheme();

  const {
    wordWrap,
    minimapEnabled,
    showLineNumbers,
    fontSize,
  } = useCodeEditorSettings();

  const {
    content,
    setContent,
    loading,
    saving,
    saveSuccess,
    saveError,
    loadError,
    isBinary,
    previewKind,
    fileProjectId,
    hasUnsavedChanges,
    handleSave,
    handleDownload,
  } = useCodeEditorDocument({
    file,
    projectPath,
  });

  // Every way of closing (Escape, the header X, the binary and media views)
  // goes through here: a dirty buffer asks first, a clean one closes at once.
  const requestClose = useCallback(async () => {
    if (
      hasUnsavedChanges
      && !(await confirm({ title: t('unsavedChanges.confirmClose', 'You have unsaved changes. Close this file and discard them?'), danger: true }))
    ) {
      return;
    }
    onClose();
  }, [confirm, hasUnsavedChanges, onClose, t]);

  // Cleared on unmount so a closed editor can never block the next open.
  useEffect(() => {
    onUnsavedChangesChange?.(hasUnsavedChanges);
    return () => onUnsavedChangesChange?.(false);
  }, [hasUnsavedChanges, onUnsavedChangesChange]);

  // The browser only shows its leave-page prompt while a listener is attached,
  // so one is registered for exactly as long as there is something to lose.
  useEffect(() => {
    if (!hasUnsavedChanges) return undefined;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Legacy trigger for browsers that ignore preventDefault() here (Chrome/Edge < 119).
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  // Keyed on the file object rather than on the line number: `useEditorSidebar`
  // builds a new one per open, so clicking the same `path:line` reference again
  // jumps again, while editing the open file never re-triggers the jump.
  const gotoTarget = useMemo<CodeEditorGotoTarget | null>(
    () => (file.line ? { line: file.line } : null),
    [file],
  );

  const isMarkdownFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'md' || extension === 'markdown';
  }, [file.name]);

  // A markdown document's relative image paths resolve from its own directory,
  // so the preview needs the document's path, not just the project it is in.
  const markdownImageContext = useMemo<MarkdownImageContext>(
    () => ({
      projectId: fileProjectId,
      projectPath,
      baseDir: imageBaseDirFromFilePath(file.path),
      isExternal: Boolean(file.isReadOnlyExternal),
    }),
    [file.path, file.isReadOnlyExternal, fileProjectId, projectPath],
  );

  const isHtmlPreviewFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'html' || extension === 'htm';
  }, [file.name]);

  const openHtmlPreview = useCallback(() => {
    const previewWindow = window.open('', '_blank');
    if (!previewWindow) return;

    previewWindow.opener = null;
    previewWindow.document.title = file.name;
    previewWindow.document.body.style.margin = '0';

    const iframe = previewWindow.document.createElement('iframe');
    iframe.title = file.name;
    iframe.sandbox.add('allow-forms', 'allow-modals', 'allow-popups', 'allow-scripts');
    iframe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:white';

    iframe.srcdoc = content;

    previewWindow.document.body.appendChild(iframe);
  }, [content, file.name]);

  const minimapExtension = useMemo(
    () => (
      createMinimapExtension({
        file,
        showDiff,
        minimapEnabled,
        isDarkMode,
      })
    ),
    [file, isDarkMode, minimapEnabled, showDiff],
  );

  const scrollToFirstChunkExtension = useMemo(
    () => createScrollToFirstChunkExtension({ file, showDiff }),
    [file, showDiff],
  );

  const toolbarPanelExtension = useMemo(
    () => (
      createEditorToolbarPanelExtension({
        file,
        showDiff,
        isSidebar,
        isExpanded,
        onToggleDiff: () => setShowDiff((previous) => !previous),
        onPopOut,
        onToggleExpand,
        labels: {
          changes: t('toolbar.changes'),
          previousChange: t('toolbar.previousChange'),
          nextChange: t('toolbar.nextChange'),
          hideDiff: t('toolbar.hideDiff'),
          showDiff: t('toolbar.showDiff'),
          collapse: t('toolbar.collapse'),
          expand: t('toolbar.expand'),
        },
      })
    ),
    [file, isExpanded, isSidebar, onPopOut, onToggleExpand, showDiff, t],
  );

  const extensions = useMemo(() => {
    const allExtensions: Extension[] = [
      ...getLanguageExtensions(file.name),
      ...toolbarPanelExtension,
    ];

    if (file.diffInfo && showDiff && file.diffInfo.old_string !== undefined) {
      allExtensions.push(
        unifiedMergeView({
          original: file.diffInfo.old_string,
          mergeControls: false,
          highlightChanges: true,
          syntaxHighlightDeletions: false,
          gutter: true,
        }),
      );
      allExtensions.push(...minimapExtension);
      allExtensions.push(...scrollToFirstChunkExtension);
    }

    if (wordWrap) {
      allExtensions.push(EditorView.lineWrapping);
    }

    return allExtensions;
  }, [
    file.diffInfo,
    file.name,
    minimapExtension,
    scrollToFirstChunkExtension,
    showDiff,
    toolbarPanelExtension,
    wordWrap,
  ]);

  useEditorKeyboardShortcuts({
    onSave: handleSave,
    onClose: requestClose,
    dependency: content,
  });

  if (loading) {
    return (
      <>
        {dialog}
        <CodeEditorLoadingState
          isDarkMode={isDarkMode}
          isSidebar={isSidebar}
          loadingText={t('loading', { fileName: file.name })}
          // A loading buffer has no edits to lose, so this closes straight away.
          onCancel={requestClose}
          cancelLabel={t('actions.cancel', 'Cancel')}
        />
      </>
    );
  }

  // Natively previewable media (image/pdf/audio/video) is rendered inline
  // instead of showing the generic "cannot be displayed" placeholder.
  if (previewKind) {
    return (
      <>
        {dialog}
        <CodeEditorMediaPreview
        file={file}
        kind={previewKind}
        projectId={fileProjectId}
        projectPath={projectPath}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        onClose={requestClose}
        onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
        labels={{
          loading: t('filePreview.loading', 'Loading preview...'),
          error: t('filePreview.error', 'Unable to display this file.'),
          openInNewTab: t('filePreview.openInNewTab', 'Open in new tab'),
          fullscreen: t('actions.fullscreen', 'Fullscreen'),
          exitFullscreen: t('actions.exitFullscreen', 'Exit fullscreen'),
          close: t('actions.close', 'Close'),
          copyPath: t('actions.copyPath', 'Copy file path'),
          pathCopied: t('actions.pathCopied', 'File path copied'),
          download: t('filePreview.download', 'Download'),
          downloadFailed: t('filePreview.downloadFailed', 'Download failed'),
          downloading: t('filePreview.downloading', 'Downloading…'),
          zoomIn: t('filePreview.zoomIn', 'Zoom in'),
          zoomOut: t('filePreview.zoomOut', 'Zoom out'),
          resetZoom: t('filePreview.resetZoom', 'Reset zoom'),
          prevPage: t('filePreview.prevPage', 'Previous page'),
          nextPage: t('filePreview.nextPage', 'Next page'),
        }}
        />
      </>
    );
  }

  // Binary file display
  if (isBinary) {
    return (
      <>
        {dialog}
        <CodeEditorBinaryFile
          file={file}
          isSidebar={isSidebar}
          isFullscreen={isFullscreen}
          onClose={requestClose}
          onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
          title={t('binaryFile.title', 'Binary File')}
          message={t('binaryFile.message', 'The file "{{fileName}}" cannot be displayed in the text editor because it is a binary file.', { fileName: file.name })}
          downloadLabel={t('binaryFile.download', 'Download')}
          downloadFailedLabel={t('binaryFile.downloadFailed', 'Download failed')}
        />
      </>
    );
  }

  const outerContainerClassName = isSidebar
    ? 'w-full h-full flex flex-col'
    : `fixed inset-0 z-[9999] md:bg-black/50 md:flex md:items-center md:justify-center md:p-4 ${isFullscreen ? 'md:p-0' : ''}`;

  const innerContainerClassName = isSidebar
    ? 'bg-background flex flex-col w-full h-full'
    : `bg-background shadow-2xl flex flex-col w-full h-full md:rounded-lg md:shadow-2xl${
      isFullscreen ? ' md:w-full md:h-full md:rounded-none' : ' md:w-full md:max-w-6xl md:h-[80vh] md:max-h-[80vh]'
    }`;

  return (
    <>
      {dialog}
      <style>{getEditorStyles(isDarkMode)}</style>
      <div className={outerContainerClassName}>
        <div className={innerContainerClassName}>
          <CodeEditorHeader
            file={file}
            projectPath={projectPath}
            isSidebar={isSidebar}
            isFullscreen={isFullscreen}
            isMarkdownFile={isMarkdownFile}
            isHtmlPreviewFile={isHtmlPreviewFile}
            markdownPreview={markdownPreview}
            saving={saving}
            saveSuccess={saveSuccess}
            hasUnsavedChanges={hasUnsavedChanges}
            onToggleMarkdownPreview={() => setMarkdownPreview((previous) => !previous)}
            onOpenHtmlPreview={openHtmlPreview}
            onOpenSettings={() => paletteOps.openSettings('appearance')}
            onDownload={handleDownload}
            onSave={handleSave}
            onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
            onClose={requestClose}
            labels={{
              showingChanges: t('header.showingChanges'),
              readOnly: t('readOnly.badge', 'Read-only'),
              copyPath: t('actions.copyPath', 'Copy file path'),
              pathCopied: t('actions.pathCopied', 'File path copied'),
              editMarkdown: t('actions.editMarkdown'),
              previewMarkdown: t('actions.previewMarkdown'),
              previewHtml: t('actions.previewHtml', 'Open HTML preview in new tab'),
              settings: t('toolbar.settings'),
              download: t('actions.download'),
              save: t('actions.save'),
              saving: t('actions.saving'),
              saved: t('actions.saved'),
              fullscreen: t('actions.fullscreen'),
              exitFullscreen: t('actions.exitFullscreen'),
              close: t('actions.close'),
              unsavedChanges: t('unsavedChanges.indicator', 'Unsaved changes'),
            }}
          />

          {(loadError || saveError) && (
            <div className="border-b border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
              {loadError ?? saveError}
            </div>
          )}

          <div className="flex-1 overflow-hidden">
            <CodeEditorSurface
              content={content}
              onChange={setContent}
              markdownPreview={markdownPreview}
              isMarkdownFile={isMarkdownFile}
              isDarkMode={isDarkMode}
              fontSize={fontSize}
              showLineNumbers={showLineNumbers}
              extensions={extensions}
              gotoTarget={gotoTarget}
              markdownImageContext={markdownImageContext}
            />
          </div>

          <CodeEditorFooter
            content={content}
            linesLabel={t('footer.lines')}
            charactersLabel={t('footer.characters')}
            shortcutsLabel={t('footer.shortcuts')}
          />
        </div>
      </div>
    </>
  );
}
