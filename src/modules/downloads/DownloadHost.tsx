import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Download, Share, X } from 'lucide-react';

import { requestDownloadLink } from '@/shared/api';
import { DownloadPluginContext } from '@/modules/downloads/pluginContext';
import { DownloadContext } from '@/shared/context/DownloadContext';
import type { SignedMediaSource } from '@/shared/types';
import { cleanDownloads, prepareFile } from '@/modules/downloads/prepareFile';

type Task = {
  source: SignedMediaSource;
  name: string;
  controller: AbortController;
  status: 'signing' | 'ready' | 'requested' | 'queued' | 'preparing' | 'share' | 'failed' | 'unsupported';
  link?: { url: string; expiresAt: number };
  file?: File;
  received?: number;
  total?: number;
};

const STORAGE_KEY = 'cloudcli.downloadManager';
const Manager = createContext({
  installed: false,
  install: (_enabled: boolean) => {},
  tasks: [] as Task[],
  open: () => {},
  remove: (_task: Task) => {},
  sign: (_task: Task) => {},
  update: (_task: Task, _patch: Partial<Task>) => {},
  prepare: (_task: Task) => {},
});

/** Mounted inside the authenticated app so switching tabs never owns a transfer. */
export function DownloadHost({ children }: { children: ReactNode }) {
  // Installation belongs to this browser, independent of the current project.
  const [installed, setInstalled] = useState(() => localStorage.getItem(STORAGE_KEY) === '1');
  // The sheet can close without disposing an active task.
  const [visible, setVisible] = useState(false);
  // Immutable rows drive both the sheet and the full plugin tab.
  const [tasks, setTasks] = useState<Task[]>([]);
  // Track outstanding work for logout, including requests not yet rendered.
  const controllers = useRef(new Set<AbortController>());
  // Serialize disk writes across all projects.
  const queue = useRef(Promise.resolve());

  useEffect(() => {
    void cleanDownloads().catch(error => console.warn('[Downloads] Cleanup unavailable', error?.name));
    const active = controllers.current;
    return () => {
      for (const controller of active) controller.abort();
      active.clear();
    };
  }, []);

  const update = useCallback((task: Task, patch: Partial<Task>) => {
    if (!task.controller.signal.aborted) {
      setTasks(rows => rows.map(row => row.controller === task.controller ? { ...row, ...patch } : row));
    }
  }, []);

  const sign = useCallback(async (task: Task) => {
    update(task, { status: 'signing', link: undefined });
    try {
      const link = await requestDownloadLink({ ...task.source, id: 'download' }, task.name, task.controller.signal);
      update(task, { status: 'ready', link });
    } catch {
      update(task, { status: 'failed' });
    }
  }, [update]);

  const start = useCallback((source: SignedMediaSource, name: string) => {
    const task: Task = { source, name, controller: new AbortController(), status: 'signing' };
    controllers.current.add(task.controller);
    setTasks(rows => [task, ...rows]);
    setVisible(true);
    void sign(task);
  }, [sign]);

  function remove(task: Task) {
    task.controller.abort();
    controllers.current.delete(task.controller);
    setTasks(rows => rows.filter(row => row.controller !== task.controller));
  }

  function prepare(task: Task) {
    if (installed && (!navigator.storage?.getDirectory || !navigator.locks
      || typeof Worker === 'undefined')) {
      update(task, { status: 'unsupported' });
      return;
    }
    update(task, { status: 'queued', received: undefined, total: undefined });
    queue.current = queue.current.then(async () => {
      const { signal } = task.controller;
      if (signal.aborted) return;
      update(task, { status: 'preparing' });
      const link = await requestDownloadLink({ ...task.source, id: 'share' }, task.name, signal);
      const file = await prepareFile(link.url, task.name, installed, signal,
        (received, total) => update(task, { received, total }));
      if (signal.aborted) return;
      if (!navigator.canShare?.({ files: [file] })) {
        task.controller.abort();
        controllers.current.delete(task.controller);
        const controller = new AbortController();
        controllers.current.add(controller);
        setTasks(rows => rows.map(row => row.controller === task.controller ? { ...row, controller, status: 'unsupported' } : row));
        return;
      }
      update(task, { status: 'share', file });
    }).catch(error => {
      if (!task.controller.signal.aborted) console.warn('[Downloads] Preparation failed', error?.name);
      update(task, { status: 'failed' });
    });
  }

  function install(enabled: boolean) {
    localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
    setInstalled(enabled);
  }

  return <DownloadPluginContext.Provider value={installed}>
    <DownloadContext.Provider value={start}>
      <Manager.Provider value={{ installed, install, tasks, open: () => setVisible(true), remove, sign, update, prepare }}>
        {children}
        {visible && createPortal(<DownloadSheet close={() => setVisible(false)} />, document.body)}
      </Manager.Provider>
    </DownloadContext.Provider>
  </DownloadPluginContext.Provider>;
}

function DownloadSheet({ close }: { close: () => void }) {
  const { t } = useTranslation();
  // Native modal keeps focus above the image viewer and editor overlays.
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} aria-label={t('downloads.title')} onCancel={close}
    className="m-auto max-h-[80dvh] w-[min(94vw,30rem)] overflow-auto rounded-2xl bg-background text-foreground shadow-xl backdrop:bg-black/50">
    <button type="button" aria-label={t('buttons.close')} onClick={close} className="absolute right-2 top-2 p-3"><X size={18} /></button>
    <DownloadList />
  </dialog>;
}

/** Workspace header restores the task sheet after closing a preview. */
export function DownloadButton() {
  const { tasks, open } = useContext(Manager);
  const { t } = useTranslation();
  return tasks.length ? <button type="button" onClick={open} aria-label={t('downloads.title')}
    className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-primary hover:bg-muted">
    <Download size={16} />{tasks.length}
  </button> : null;
}

/** Plugins settings install the bundled manager locally without a server process. */
export function DownloadPluginSettings() {
  const { installed, install } = useContext(Manager);
  const { t } = useTranslation('common');
  return <div className="flex items-center gap-3 rounded-lg border bg-card p-3 text-sm">
    <Download size={18} />
    <div className="flex-1"><strong>{t('downloads.title')}</strong>
      <p className="text-xs text-muted-foreground">{t('downloads.description')}</p></div>
    <button type="button" className="rounded-lg bg-muted px-3 py-2" onClick={() => install(!installed)}>
      {t(installed ? 'downloads.uninstall' : 'downloads.install')}
    </button>
  </div>;
}

const action = 'inline-flex min-h-10 items-center gap-2 rounded-lg bg-muted px-3 text-sm font-medium hover:opacity-80';

/** Shared by the plugin workspace tab and the host's compact handoff sheet. */
export function DownloadList() {
  const { tasks, installed, update, remove, sign, prepare } = useContext(Manager);
  const { t } = useTranslation();
  return <section className="mx-auto max-w-2xl space-y-3 p-5">
    <h2 className="pr-8 font-semibold">{t('downloads.title')}</h2>
    {!tasks.length && <p className="text-sm text-muted-foreground">{t('downloads.empty')}</p>}
    {tasks.map((task, index) => {
      const busy = ['signing', 'preparing', 'queued'].includes(task.status);
      return <article key={index} className="space-y-3 rounded-xl border bg-card p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="break-words text-sm font-medium">{task.name}</h3>
            <p role="status" className="mt-1 text-xs text-muted-foreground">{t('downloads.' + task.status)}
              {task.status === 'preparing' && task.received ? ' · ' + (task.received / 1048576).toFixed(1) + ' MB' : ''}
            </p>
          </div>
          <button type="button" className="shrink-0 whitespace-nowrap p-2 text-xs text-muted-foreground" onClick={() => remove(task)}>
            {t(busy ? 'buttons.cancel' : 'downloads.remove')}
          </button>
        </div>
        {task.status === 'preparing' && <progress className="w-full" value={task.total ? task.received : undefined} max={task.total || 1} />}
        {!busy && <div className="flex flex-wrap gap-2">
          {task.link ? <a download={task.name} href={task.link.url} referrerPolicy="no-referrer"
            className={action + ' bg-primary text-primary-foreground'} onClick={event => {
              if (task.link!.expiresAt <= Date.now() + 5000) {
                event.preventDefault();
                sign(task);
              } else update(task, { status: 'requested' });
            }}><Download size={16} />{t('downloads.save')}</a>
            : <button type="button" className={action} onClick={() => sign(task)}>{t('buttons.retry')}</button>}
          {task.file ? <button type="button" className={action} onClick={async () => {
            try {
              await navigator.share({ files: [task.file!] });
              remove(task);
            } catch (error) {
              if (!(error instanceof DOMException && error.name === 'AbortError')) update(task, { status: 'failed' });
            }
          }}><Share size={16} />{t('downloads.send')}</button>
            : task.link && task.status !== 'unsupported' && typeof navigator.share === 'function' &&
              <button type="button" className={action} onClick={() => prepare(task)}>{t('downloads.prepare')}</button>}
        </div>}
        {!installed && task.status === 'ready' && typeof navigator.share === 'function' &&
          <p className="text-xs text-muted-foreground">{t('downloads.memory')}</p>}
      </article>;
    })}
  </section>;
}
