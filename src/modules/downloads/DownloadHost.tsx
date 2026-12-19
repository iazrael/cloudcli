import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  MoreHorizontal,
  Music,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';

import { requestDownloadLink } from '@/shared/api';
import { DownloadContext } from '@/modules/downloads/context/DownloadContext';
import { getIsPWA } from '@/shared/hooks/useDeviceSettings';
import type { SignedMediaSource } from '@/shared/types';
import { UnifiedImageViewer } from '@/shared/ui';
import { downloadBlob } from '@/shared/utils';
import {
  cleanDownloads,
  LARGE_FILE_BYTES,
  LargeFileOpfsError,
  prepareFile,
} from '@/modules/downloads/prepareFile';

type TaskStatus = 'queued' | 'downloading' | 'ready' | 'failed';

type DownloadTask = {
  id: string;
  sourceKey: string;
  source: SignedMediaSource;
  name: string;
  controller: AbortController;
  status: TaskStatus;
  received: number;
  total?: number;
  file?: File;
  saved?: boolean;
  link?: { url: string; expiresAt: number };
  errorReason?: 'largeOpfsUnavailable' | 'failed';
};

type DownloadToast =
  | { id: string; kind: 'queued'; name: string }
  | { id: string; kind: 'alreadyQueued'; name: string }
  | { id: string; kind: 'ready'; taskId: string; name: string }
  | { id: string; kind: 'failed'; taskId: string; name: string }
  // Direct-download failures carry the origin so the toast can offer a fresh
  // "Start download" attempt: the button click is a new user gesture, which
  // also recovers a download the browser blocked after the original expired.
  | { id: string; kind: 'directError'; name: string; source: SignedMediaSource; taskId?: string };

type ManagerValue = {
  tasks: DownloadTask[];
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  openPreview: (task: DownloadTask) => void;
  cancelOrRemove: (task: DownloadTask) => void;
  clearCompleted: () => void;
  retryTask: (task: DownloadTask) => void;
  saveTask: (task: DownloadTask) => Promise<void>;
  directDownloadTask: (task: DownloadTask) => Promise<void>;
  retryDirectDownload: (source: SignedMediaSource, name: string) => void;
};

const Manager = createContext<ManagerValue>({
  tasks: [],
  drawerOpen: false,
  openDrawer: () => {},
  closeDrawer: () => {},
  openPreview: () => {},
  cancelOrRemove: () => {},
  clearCompleted: () => {},
  retryTask: () => {},
  saveTask: async () => {},
  directDownloadTask: async () => {},
  retryDirectDownload: () => {},
});

const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi', 'ogv']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'avif']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus']);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', '7z', 'rar', 'xz']);

function isMobileDownloadEnvironment(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (getIsPWA()) return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return true;
  }
  return navigator.maxTouchPoints > 0 && /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent);
}

function triggerDirectUrl(url: string, name: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.referrerPolicy = 'no-referrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getFileIcon(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (VIDEO_EXTS.has(ext)) return Film;
  if (IMAGE_EXTS.has(ext)) return ImageIcon;
  if (AUDIO_EXTS.has(ext)) return Music;
  if (ARCHIVE_EXTS.has(ext)) return Archive;
  return FileText;
}

type PreviewKind = 'image' | 'video' | 'audio';

function getPreviewKind(name: string, mimeType?: string): PreviewKind | null {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (IMAGE_EXTS.has(ext) || mimeType?.startsWith('image/')) return 'image';
  if (VIDEO_EXTS.has(ext) || mimeType?.startsWith('video/')) return 'video';
  if (AUDIO_EXTS.has(ext) || mimeType?.startsWith('audio/')) return 'audio';
  return null;
}

function getSourceKey(source: SignedMediaSource): string {
  switch (source.kind) {
    case 'asset':
      return `asset:${source.projectId ?? ''}:${source.filename}:${source.fallbackPath ?? ''}`;
    case 'project':
      return `project:${source.projectId}:${source.path}`;
    case 'external':
      return `external:${source.projectId ?? ''}:${source.path}`;
  }
}

/**
 * Used by App to host the authenticated download pipeline so switching views
 * or closing previews never interrupts an in-flight transfer.
 */
export function DownloadHost({ children }: { children: ReactNode }) {
  // Bottom drawer visibility is decoupled from task lifecycle so closing it keeps transfers alive.
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Active and completed mobile download tasks rendered by the header badge, toast, and drawer.
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  // Non-blocking toast shown when a mobile download starts, finishes, or fails.
  const [toast, setToast] = useState<DownloadToast | null>(null);
  // Active local media preview opened from a completed download row.
  const [previewTaskId, setPreviewTaskId] = useState<string | null>(null);

  const controllers = useRef(new Set<AbortController>());
  const queue = useRef(Promise.resolve());
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tasksRef = useRef<DownloadTask[]>([]);

  const applyTasks = useCallback((updater: (rows: DownloadTask[]) => DownloadTask[]) => {
    const next = updater(tasksRef.current);
    tasksRef.current = next;
    setTasks(next);
  }, []);

  const showToast = useCallback((next: DownloadToast, durationMs: number) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(next);
    toastTimer.current = setTimeout(() => {
      setToast(current => (current?.id === next.id ? null : current));
    }, durationMs);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(null);
  }, []);

  useEffect(() => {
    void cleanDownloads().catch(error => console.warn('[Downloads] Cleanup unavailable', error?.name));
    const active = controllers.current;
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      for (const controller of active) controller.abort();
      active.clear();
    };
  }, []);

  const updateTask = useCallback((id: string, controller: AbortController, patch: Partial<DownloadTask>) => {
    if (controller.signal.aborted) return;
    applyTasks(rows => rows.map(row => (row.id === id && row.controller === controller ? { ...row, ...patch } : row)));
  }, [applyTasks]);

  const enqueueTask = useCallback((task: DownloadTask) => {
    const { id, controller, source, name } = task;
    queue.current = queue.current.then(async () => {
      const { signal } = controller;
      if (signal.aborted) return;
      updateTask(id, controller, { status: 'downloading', errorReason: undefined });
      const link = await requestDownloadLink({ ...source, id: 'download' }, name, signal);
      if (signal.aborted) return;
      updateTask(id, controller, { link });
      const file = await prepareFile(link.url, name, signal, (received, total) => {
        updateTask(id, controller, { received, total: total || undefined });
      });
      if (signal.aborted) return;
      updateTask(id, controller, {
        status: 'ready',
        file,
        received: file.size,
        total: file.size,
      });
      showToast({ id: crypto.randomUUID(), kind: 'ready', taskId: id, name }, 6000);
    }).catch(error => {
      if (controller.signal.aborted) return;
      console.warn('[Downloads] Transfer failed', error instanceof Error ? error.name : 'Error');
      const errorReason = error instanceof LargeFileOpfsError ? 'largeOpfsUnavailable' : 'failed';
      updateTask(id, controller, { status: 'failed', errorReason });
      showToast({ id: crypto.randomUUID(), kind: 'failed', taskId: id, name }, 5000);
    });
  }, [showToast, updateTask]);

  const retryTask = useCallback((task: DownloadTask) => {
    task.controller.abort();
    controllers.current.delete(task.controller);
    const controller = new AbortController();
    controllers.current.add(controller);
    const nextTask: DownloadTask = {
      ...task,
      controller,
      status: 'queued',
      received: 0,
      total: undefined,
      file: undefined,
      saved: false,
      errorReason: undefined,
    };
    applyTasks(rows => rows.map(row => (row.id === task.id ? nextTask : row)));
    enqueueTask(nextTask);
  }, [applyTasks, enqueueTask]);

  // Desktop native download: sign a short-lived link and trigger it inside the
  // current user gesture. Also reused by the error toast's "Start download"
  // button, whose fresh gesture recovers an expired or blocked trigger.
  const retryDirectDownload = useCallback((source: SignedMediaSource, name: string) => {
    const controller = new AbortController();
    controllers.current.add(controller);
    void requestDownloadLink({ ...source, id: 'download' }, name, controller.signal)
      .then(link => {
        if (!controller.signal.aborted) triggerDirectUrl(link.url, name);
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          console.warn('[Downloads] Direct download link failed', error instanceof Error ? error.name : 'Error');
          showToast({ id: crypto.randomUUID(), kind: 'directError', name, source }, 6000);
        }
      })
      .finally(() => {
        controllers.current.delete(controller);
      });
  }, [showToast]);

  const start = useCallback((source: SignedMediaSource, name: string) => {
    if (!isMobileDownloadEnvironment()) {
      retryDirectDownload(source, name);
      return;
    }

    const sourceKey = getSourceKey(source);
    const existing = tasksRef.current.find(row => row.sourceKey === sourceKey);
    if (existing) {
      if (existing.status === 'queued' || existing.status === 'downloading') {
        showToast({ id: crypto.randomUUID(), kind: 'alreadyQueued', name: existing.name }, 3500);
        return;
      }
      if (existing.status === 'ready') {
        showToast({ id: crypto.randomUUID(), kind: 'ready', taskId: existing.id, name: existing.name }, 6000);
        return;
      }
      retryTask(existing);
      showToast({ id: crypto.randomUUID(), kind: 'queued', name: existing.name }, 3500);
      return;
    }

    const controller = new AbortController();
    controllers.current.add(controller);
    const task: DownloadTask = {
      id: crypto.randomUUID(),
      sourceKey,
      source,
      name,
      controller,
      status: 'queued',
      received: 0,
    };
    applyTasks(rows => [task, ...rows]);
    showToast({ id: crypto.randomUUID(), kind: 'queued', name }, 3500);
    enqueueTask(task);
  }, [applyTasks, enqueueTask, retryDirectDownload, retryTask, showToast]);

  const cancelOrRemove = useCallback((task: DownloadTask) => {
    task.controller.abort();
    controllers.current.delete(task.controller);
    applyTasks(rows => rows.filter(row => row.id !== task.id));
    setToast(current => (current && 'taskId' in current && current.taskId === task.id ? null : current));
  }, [applyTasks]);

  const clearCompleted = useCallback(() => {
    applyTasks(rows => {
      const kept: DownloadTask[] = [];
      for (const row of rows) {
        if (row.status === 'ready') {
          row.controller.abort();
          controllers.current.delete(row.controller);
        } else {
          kept.push(row);
        }
      }
      return kept;
    });
  }, [applyTasks]);

  const saveTask = useCallback(async (task: DownloadTask) => {
    if (!task.file) return;
    const { file, name } = task;
    if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        updateTask(task.id, task.controller, { saved: true });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        console.warn('[Downloads] Share failed, falling back to blob link', error instanceof Error ? error.name : 'Error');
      }
    }
    downloadBlob(file, name);
    updateTask(task.id, task.controller, { saved: true });
  }, [updateTask]);

  const directDownloadTask = useCallback(async (task: DownloadTask) => {
    const existingLink = task.link && task.link.expiresAt > Date.now() + 5000 ? task.link : undefined;
    if (task.status === 'queued' || task.status === 'downloading') {
      cancelOrRemove(task);
    }
    if (existingLink) {
      triggerDirectUrl(existingLink.url, task.name);
      return;
    }
    const controller = new AbortController();
    controllers.current.add(controller);
    try {
      const link = await requestDownloadLink({ ...task.source, id: 'download' }, task.name, controller.signal);
      if (!controller.signal.aborted) triggerDirectUrl(link.url, task.name);
    } catch (error) {
      if (!controller.signal.aborted) {
        console.warn('[Downloads] Direct download fallback failed', error instanceof Error ? error.name : 'Error');
        showToast({ id: crypto.randomUUID(), kind: 'directError', name: task.name, source: task.source, taskId: task.id }, 6000);
      }
    } finally {
      controllers.current.delete(controller);
    }
  }, [cancelOrRemove, showToast]);

  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const openPreview = useCallback((task: DownloadTask) => {
    if (task.status === 'ready' && task.file && getPreviewKind(task.name, task.file.type)) {
      setPreviewTaskId(task.id);
    }
  }, []);
  const closePreview = useCallback(() => setPreviewTaskId(null), []);

  const activePreview = previewTaskId
    ? tasks.find(row => row.id === previewTaskId && row.status === 'ready' && row.file) ?? null
    : null;

  return (
    <DownloadContext.Provider value={start}>
      <Manager.Provider
        value={{
          tasks,
          drawerOpen,
          openDrawer,
          closeDrawer,
          openPreview,
          cancelOrRemove,
          clearCompleted,
          retryTask,
          saveTask,
          directDownloadTask,
          retryDirectDownload,
        }}
      >
        {children}
        {toast && createPortal(
          <DownloadToastBar toast={toast} dismiss={dismissToast} />,
          document.body,
        )}
        {drawerOpen && !activePreview && createPortal(
          <DownloadDrawer />,
          document.body,
        )}
        {activePreview && (
          <DownloadPreviewModal task={activePreview} onClose={closePreview} />
        )}
      </Manager.Provider>
    </DownloadContext.Provider>
  );
}

/**
 * Used by WorkspaceHeader to show active/completed mobile download count
 * and reopen the bottom download drawer.
 */
export function DownloadButton() {
  const { tasks, openDrawer } = useContext(Manager);
  const { t } = useTranslation();
  if (!tasks.length) return null;
  const activeCount = tasks.filter(task => task.status === 'queued' || task.status === 'downloading').length;
  const unsavedCount = tasks.filter(task => task.status === 'ready' && !task.saved).length;
  const highlight = activeCount > 0 || unsavedCount > 0;
  const badgeCount = activeCount > 0 ? activeCount : unsavedCount > 0 ? unsavedCount : tasks.length;
  return (
    <button
      type="button"
      onClick={openDrawer}
      aria-label={t('downloads.title')}
      className={`relative flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium hover:bg-muted ${highlight ? 'text-primary' : 'text-muted-foreground'}`}
    >
      {activeCount > 0 ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <Download size={15} aria-hidden="true" />}
      <span>{badgeCount}</span>
    </button>
  );
}

function DownloadToastBar({ toast, dismiss }: { toast: DownloadToast; dismiss: () => void }) {
  const { tasks, openDrawer, saveTask, directDownloadTask, retryDirectDownload } = useContext(Manager);
  const { t } = useTranslation();
  const readyTask = toast.kind === 'ready' ? tasks.find(row => row.id === toast.taskId) : undefined;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 left-1/2 z-[10020] flex w-[min(92vw,24rem)] -translate-x-1/2 items-center gap-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5 text-card-foreground shadow-lg"
      style={{ marginBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      {toast.kind === 'ready' && <CheckCircle2 size={18} className="shrink-0 text-emerald-500" aria-hidden="true" />}
      {(toast.kind === 'queued' || toast.kind === 'alreadyQueued') && <Download size={18} className="shrink-0 text-primary" aria-hidden="true" />}
      {(toast.kind === 'failed' || toast.kind === 'directError') && (
        <AlertCircle size={18} className="shrink-0 text-destructive" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{toast.name}</p>
        <p className="text-[11px] text-muted-foreground">
          {toast.kind === 'queued' && t('downloads.toastQueued')}
          {toast.kind === 'alreadyQueued' && t('downloads.toastAlreadyQueued')}
          {toast.kind === 'ready' && t('downloads.toastReady')}
          {toast.kind === 'failed' && t('downloads.toastFailed')}
          {toast.kind === 'directError' && t('downloads.toastDirectError')}
        </p>
      </div>
      {toast.kind === 'ready' && readyTask && (
        <button
          type="button"
          onClick={() => {
            dismiss();
            void saveTask(readyTask);
          }}
          className="shrink-0 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
        >
          {t('downloads.save')}
        </button>
      )}
      {toast.kind === 'directError' && (
        <button
          type="button"
          onClick={() => {
            dismiss();
            const task = toast.taskId ? tasks.find(row => row.id === toast.taskId) : undefined;
            if (task) void directDownloadTask(task);
            else retryDirectDownload(toast.source, toast.name);
          }}
          className="shrink-0 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
        >
          {t('downloads.startDownload')}
        </button>
      )}
      {(toast.kind === 'queued' || toast.kind === 'alreadyQueued' || toast.kind === 'failed') && (
        <button
          type="button"
          onClick={() => {
            dismiss();
            openDrawer();
          }}
          className="shrink-0 rounded-lg bg-muted px-2.5 py-1.5 text-xs font-medium text-foreground hover:opacity-80"
        >
          {t('downloads.view')}
        </button>
      )}
      <button
        type="button"
        aria-label={t('buttons.close')}
        onClick={dismiss}
        className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted"
      >
        <X size={14} />
      </button>
    </div>
  );
}

type OverflowMenuState = {
  taskId: string;
  top?: number;
  bottom?: number;
  right: number;
};

function DownloadDrawer() {
  const {
    tasks,
    closeDrawer,
    openPreview,
    cancelOrRemove,
    clearCompleted,
    retryTask,
    saveTask,
    directDownloadTask,
  } = useContext(Manager);
  const { t } = useTranslation();
  // Tracks the active overflow menu and its viewport-fixed anchor coordinates.
  const [openMenu, setOpenMenu] = useState<OverflowMenuState | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (openMenu) setOpenMenu(null);
      else closeDrawer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeDrawer, openMenu]);

  const activeTasks = tasks.filter(task => task.status !== 'ready');
  const unsavedTasks = tasks.filter(task => task.status === 'ready' && !task.saved);
  const savedTasks = tasks.filter(task => task.status === 'ready' && task.saved);
  const completedCount = unsavedTasks.length + savedTasks.length;
  const inProgressCount = tasks.filter(task => task.status === 'queued' || task.status === 'downloading').length;
  const orderedTasks = [...activeTasks, ...unsavedTasks, ...savedTasks];

  const summaryParts: string[] = [];
  if (inProgressCount > 0) summaryParts.push(t('downloads.summaryActive', { count: inProgressCount }));
  if (unsavedTasks.length > 0) summaryParts.push(t('downloads.summaryUnsaved', { count: unsavedTasks.length }));
  if (savedTasks.length > 0) summaryParts.push(t('downloads.summarySaved', { count: savedTasks.length }));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('downloads.title')}
      className="fixed inset-0 z-[10010] flex flex-col justify-end"
    >
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-black/45"
        onClick={closeDrawer}
      />
      <section
        className="relative z-10 mx-auto flex max-h-[78dvh] w-full max-w-xl flex-col rounded-t-2xl border-t border-border bg-background text-foreground shadow-2xl"
        style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
        onClick={() => setOpenMenu(null)}
      >
        <div className="flex justify-center pb-1 pt-2.5">
          <span className="h-1 w-9 rounded-full bg-muted-foreground/30" aria-hidden="true" />
        </div>

        <header className="flex items-center justify-between gap-2 border-b border-border px-4 pb-3 pt-1">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{t('downloads.title')}</h2>
            {summaryParts.length > 0 && (
              <p className="text-xs text-muted-foreground">{summaryParts.join(' · ')}</p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {completedCount > 0 && (
              <button
                type="button"
                onClick={clearCompleted}
                className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {t('downloads.clearCompleted')}
              </button>
            )}
            <button
              type="button"
              aria-label={t('buttons.close')}
              onClick={closeDrawer}
              className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X size={18} />
            </button>
          </div>
        </header>

        <div
          className="flex-1 divide-y divide-border/60 overflow-y-auto"
          onScroll={() => setOpenMenu(null)}
        >
          {!orderedTasks.length && (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">{t('downloads.empty')}</p>
          )}
          {orderedTasks.map(task => {
            const Icon = getFileIcon(task.name);
            const isBusy = task.status === 'queued' || task.status === 'downloading';
            const percent = task.total ? Math.min(100, Math.round((task.received / task.total) * 100)) : null;
            const isLarge = Boolean(task.total && task.total > LARGE_FILE_BYTES);
            const menuOpen = openMenu?.taskId === task.id;

            let metaText = '';
            if (task.status === 'queued') {
              metaText = t('downloads.queued');
            } else if (task.status === 'downloading') {
              metaText = task.total
                ? `${formatBytes(task.received)} / ${formatBytes(task.total)} · ${percent}%`
                : formatBytes(task.received);
            } else if (task.status === 'ready') {
              const stateLabel = task.saved ? t('downloads.saved') : t('downloads.completed');
              metaText = task.total
                ? `${stateLabel} · ${formatBytes(task.total)}`
                : stateLabel;
            } else {
              metaText = task.errorReason === 'largeOpfsUnavailable'
                ? t('downloads.largeOpfsUnavailable')
                : t('downloads.failed');
            }

            const isSaved = task.status === 'ready' && Boolean(task.saved);
            const canPreview = task.status === 'ready' && Boolean(task.file) && Boolean(getPreviewKind(task.name, task.file?.type));

            const bodyContent = (
              <>
                <TaskThumbnail task={task} Icon={Icon} isSaved={isSaved} />

                <div className="min-w-0 flex-1 space-y-1 text-left">
                  <p className={`truncate text-sm font-medium ${isSaved ? 'text-muted-foreground' : 'text-foreground'}`}>
                    {task.name}
                  </p>
                  {task.status === 'downloading' && (
                    <div
                      role="progressbar"
                      aria-valuenow={percent ?? undefined}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className={percent !== null
                          ? 'h-full rounded-full bg-primary transition-[width] duration-150'
                          : 'h-full w-1/3 animate-pulse rounded-full bg-primary'}
                        style={percent !== null ? { width: `${percent}%` } : undefined}
                      />
                    </div>
                  )}
                  <p
                    role="status"
                    className={
                      task.status === 'failed'
                        ? 'text-xs text-destructive'
                        : isSaved
                          ? 'text-xs text-emerald-600 dark:text-emerald-400'
                          : task.status === 'ready'
                            ? 'text-xs font-medium text-primary'
                            : 'text-xs text-muted-foreground'
                    }
                  >
                    {metaText}
                  </p>
                </div>
              </>
            );

            return (
              <div key={task.id} className="relative flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  {canPreview ? (
                    <button
                      type="button"
                      onClick={() => openPreview(task)}
                      className="flex w-full min-w-0 items-center gap-3 rounded-lg text-left transition-opacity active:opacity-70"
                    >
                      {bodyContent}
                    </button>
                  ) : (
                    <div className="flex min-w-0 items-center gap-3">
                      {bodyContent}
                    </div>
                  )}
                  {task.status === 'downloading' && isLarge && (
                    <p className="ml-12 text-[11px] text-muted-foreground">{t('downloads.largeFileHint')}</p>
                  )}
                  {((task.status === 'downloading' && isLarge) || task.status === 'failed') && (
                    <button
                      type="button"
                      onClick={() => void directDownloadTask(task)}
                      className="ml-12 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      {t('downloads.browserDirect')}
                    </button>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {isBusy && (
                    <button
                      type="button"
                      onClick={() => cancelOrRemove(task)}
                      className="rounded-lg bg-muted px-2.5 py-1.5 text-xs font-medium text-foreground hover:opacity-80"
                    >
                      {t('buttons.cancel')}
                    </button>
                  )}
                  {task.status === 'ready' && (
                    <button
                      type="button"
                      onClick={() => void saveTask(task)}
                      className={isSaved
                        ? 'inline-flex items-center gap-1 rounded-lg bg-muted px-2.5 py-1.5 text-xs font-medium text-foreground hover:opacity-80'
                        : 'inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90'}
                    >
                      <Download size={13} aria-hidden="true" />
                      {isSaved ? t('downloads.saveAgain') : t('downloads.save')}
                    </button>
                  )}
                  {task.status === 'failed' && (
                    <button
                      type="button"
                      onClick={() => retryTask(task)}
                      className="inline-flex items-center gap-1 rounded-lg bg-muted px-2.5 py-1.5 text-xs font-medium text-foreground hover:opacity-80"
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      {t('buttons.retry')}
                    </button>
                  )}

                  <button
                    type="button"
                    aria-label={t('downloads.moreActions')}
                    aria-expanded={menuOpen}
                    onClick={event => {
                      event.stopPropagation();
                      if (menuOpen) {
                        setOpenMenu(null);
                        return;
                      }
                      const rect = event.currentTarget.getBoundingClientRect();
                      const right = Math.max(8, window.innerWidth - rect.right);
                      const spaceBelow = window.innerHeight - rect.bottom;
                      if (spaceBelow >= 112) {
                        setOpenMenu({ taskId: task.id, top: rect.bottom + 6, right });
                      } else {
                        setOpenMenu({ taskId: task.id, bottom: Math.max(8, window.innerHeight - rect.top + 6), right });
                      }
                    }}
                    className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <MoreHorizontal size={16} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {inProgressCount > 0 && (
          <footer className="border-t border-border bg-muted/40 px-4 py-2 text-center text-[11px] text-muted-foreground">
            {t('downloads.foregroundHint')}
          </footer>
        )}
      </section>

      {openMenu && (() => {
        const menuTask = tasks.find(row => row.id === openMenu.taskId);
        if (!menuTask) return null;
        return createPortal(
          <>
            <div
              aria-hidden="true"
              className="fixed inset-0 z-[10014]"
              onClick={() => setOpenMenu(null)}
            />
            <div
              role="menu"
              style={{
                top: openMenu.top,
                bottom: openMenu.bottom,
                right: openMenu.right,
              }}
              className="fixed z-[10015] w-44 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpenMenu(null);
                  void directDownloadTask(menuTask);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-muted"
              >
                <ExternalLink size={14} aria-hidden="true" />
                {t('downloads.browserDirect')}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpenMenu(null);
                  cancelOrRemove(menuTask);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-destructive hover:bg-muted"
              >
                <Trash2 size={14} aria-hidden="true" />
                {t('downloads.remove')}
              </button>
            </div>
          </>,
          document.body,
        );
      })()}
    </div>
  );
}

function useObjectUrl(file: File | undefined, enabled: boolean): string | null {
  const url = useMemo(() => {
    if (!enabled || !file || typeof URL.createObjectURL !== 'function') return null;
    return URL.createObjectURL(file);
  }, [enabled, file]);

  useEffect(() => {
    if (!url) return;
    return () => {
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    };
  }, [url]);

  return url;
}

function TaskThumbnail({
  task,
  Icon,
  isSaved,
}: {
  task: DownloadTask;
  Icon: typeof FileText;
  isSaved: boolean;
}) {
  const isReadyImage = task.status === 'ready'
    && Boolean(task.file)
    && getPreviewKind(task.name, task.file?.type) === 'image';
  const thumbUrl = useObjectUrl(task.file, isReadyImage);

  return (
    <div className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted ${isSaved ? 'text-muted-foreground/70' : 'text-muted-foreground'}`}>
      {thumbUrl ? (
        <img
          src={thumbUrl}
          alt=""
          className={`h-full w-full rounded-lg object-cover ${isSaved ? 'opacity-75' : ''}`}
        />
      ) : (
        <Icon size={18} aria-hidden="true" />
      )}
      {isSaved && (
        <CheckCircle2
          size={14}
          aria-hidden="true"
          className="absolute -bottom-1 -right-1 rounded-full bg-background text-emerald-500"
        />
      )}
    </div>
  );
}

function DownloadPreviewModal({ task, onClose }: { task: DownloadTask; onClose: () => void }) {
  const { saveTask } = useContext(Manager);
  const { t } = useTranslation();
  const kind = getPreviewKind(task.name, task.file?.type);
  const objectUrl = useObjectUrl(task.file, Boolean(kind));

  useEffect(() => {
    if (kind === 'image') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [kind, onClose]);

  if (!kind || !objectUrl) return null;

  if (kind === 'image') {
    return (
      <UnifiedImageViewer
        src={objectUrl}
        title={task.name}
        onClose={onClose}
      />
    );
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={task.name}
      className="fixed inset-0 z-[10015] flex flex-col bg-black/95 text-white"
    >
      <header
        className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-4 py-3"
        style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top, 0px))' }}
      >
        <p className="min-w-0 flex-1 truncate text-sm font-medium">{task.name}</p>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void saveTask(task)}
            className="inline-flex items-center gap-1 rounded-lg bg-white/15 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/25"
          >
            <Download size={14} aria-hidden="true" />
            {task.saved ? t('downloads.saveAgain') : t('downloads.save')}
          </button>
          <button
            type="button"
            aria-label={t('buttons.close')}
            onClick={onClose}
            className="rounded-lg p-1.5 text-white/80 hover:bg-white/15 hover:text-white"
          >
            <X size={18} />
          </button>
        </div>
      </header>

      <div className="flex flex-1 items-center justify-center overflow-hidden p-4">
        {kind === 'video' ? (
          <video
            src={objectUrl}
            controls
            playsInline
            autoPlay
            className="max-h-full max-w-full rounded-lg"
          />
        ) : (
          <div className="flex w-full max-w-md flex-col items-center gap-5 rounded-2xl bg-white/10 p-6">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-white/15">
              <Music size={32} aria-hidden="true" />
            </div>
            <p className="w-full truncate text-center text-sm font-medium">{task.name}</p>
            <audio src={objectUrl} controls autoPlay className="w-full" />
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
