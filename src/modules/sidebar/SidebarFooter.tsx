import { Settings, ArrowUpCircle, AlertTriangle, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';

import type { ReleaseInfo, SystemUpdateController } from '@/shared/types';
import { hardReloadPage } from '@/shared/utils';

type SidebarFooterProps = {
  updateAvailable: boolean;
  selfUpdate: SystemUpdateController;
  restartRequired: boolean;
  releaseInfo: ReleaseInfo | null;
  latestVersion: string | null;
  onShowVersionModal: () => void;
  onShowSettings: () => void;
  t: TFunction;
};

/** Rendered by SidebarContent at the bottom of the panel for settings and update status. */
export default function SidebarFooter({
  updateAvailable,
  selfUpdate,
  restartRequired,
  releaseInfo,
  latestVersion,
  onShowVersionModal,
  onShowSettings,
  t,
}: SidebarFooterProps) {
  // The entry only renders when there is something to do: a deployable update,
  // a running job, or a broken deploy configuration. An up-to-date install
  // stays quiet — "merge to main" makes the entry reappear on the next status
  // poll as a highlighted deploy action.
  const deployEntry = selfUpdate.deployConfigured;
  const status = selfUpdate.status;
  const deployUnavailable = deployEntry && status != null && !status.supported;
  const reloadReady = selfUpdate.reloadAvailable;
  const highlighted = reloadReady || selfUpdate.updateAvailable || selfUpdate.isUpdating || (!deployEntry && updateAvailable);
  const showUpdateEntry = highlighted || deployUnavailable;
  const handleEntryClick = reloadReady ? hardReloadPage : onShowVersionModal;
  const EntryIcon = reloadReady ? RefreshCw : ArrowUpCircle;
  const [updateTitle, updateHint] = (() => {
    if (reloadReady) return [t('version.reloadReady'), t('version.reloadHint')];
    if (selfUpdate.isUpdating) return [t('version.updating'), t('version.viewProgress')];
    if (deployEntry) {
      if (selfUpdate.updateAvailable) return [t('version.deployAvailable'), t('version.deployActionHint')];
      // Only the broken-config state still renders; up-to-date hides the entry.
      return [t('version.deployUnavailable'), t('version.deployOpenHint')];
    }
    const hint = t('version.updateAvailable');
    if (selfUpdate.updateAvailable) {
      if (status?.availableMode === 'npm') return [`CloudCLI ${status.npmVersion}`, hint];
      if (status?.availableMode === 'pull') return [t('version.commitsBehind', { count: status.behind }), hint];
      return [t('version.rebuildAvailable'), hint];
    }
    return [releaseInfo?.title || `v${latestVersion}`, hint];
  })();

  return (
    <div className="flex-shrink-0" style={{ paddingBottom: 'var(--safe-area-inset-bottom)' }}>
      {/* Restart-required banner: the running server version differs from the
          installed/frontend version (updated but not restarted). */}
      {restartRequired && (
        <>
          <div className="nav-divider" />
          <div className="px-2 py-1.5 md:px-2 md:py-1.5">
            <div className="flex items-center gap-2.5 rounded-lg border border-amber-300/60 bg-amber-50/80 px-2.5 py-2 dark:border-amber-700/40 dark:bg-amber-900/15">
              <AlertTriangle className="h-4 w-4 flex-shrink-0 text-amber-500 dark:text-amber-400" />
              <span className="min-w-0 flex-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                {t('version.restartRequired')}
              </span>
            </div>
          </div>
        </>
      )}

      {/* Update / deploy entry */}
      {showUpdateEntry && (
        <>
          <div className="nav-divider" />
          {/* Desktop update */}
          <div className="hidden px-2 py-1.5 md:block">
            <button
              className={`group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${highlighted ? 'hover:bg-blue-50/80 dark:hover:bg-blue-900/15' : 'hover:bg-accent/60'}`}
              onClick={handleEntryClick}
            >
              <div className="relative flex-shrink-0">
                <EntryIcon className={`h-4 w-4 ${highlighted ? 'text-blue-500 dark:text-blue-400' : 'text-muted-foreground'}`} />
                {highlighted && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />}
              </div>
              <div className="min-w-0 flex-1">
                <span className={`block truncate text-sm font-normal ${highlighted ? 'text-blue-600 dark:text-blue-300' : 'text-muted-foreground'}`}>
                  {updateTitle}
                </span>
                <span className={`text-[10px] ${highlighted ? 'text-blue-500/70 dark:text-blue-400/60' : 'text-muted-foreground/70'}`}>
                  {updateHint}
                </span>
              </div>
            </button>
          </div>

          {/* Mobile update */}
          <div className="px-3 py-2 md:hidden">
            <button
              className={`flex h-11 w-full items-center gap-3 rounded-xl border px-3.5 transition-all active:scale-[0.98] ${highlighted ? 'border-blue-200/60 bg-blue-50/80 dark:border-blue-700/40 dark:bg-blue-900/15' : 'border-border/60 bg-muted/40'}`}
              onClick={handleEntryClick}
            >
              <div className="relative flex-shrink-0">
                <EntryIcon className={`h-4 w-4 ${highlighted ? 'text-blue-500 dark:text-blue-400' : 'text-muted-foreground'}`} />
                {highlighted && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />}
              </div>
              <div className="min-w-0 flex-1 text-left">
                <span className={`block truncate text-sm font-normal ${highlighted ? 'text-blue-600 dark:text-blue-300' : 'text-foreground'}`}>
                  {updateTitle}
                </span>
                <span className={`text-xs ${highlighted ? 'text-blue-500/70 dark:text-blue-400/60' : 'text-muted-foreground'}`}>
                  {updateHint}
                </span>
              </div>
            </button>
          </div>
        </>
      )}

      {/* Settings */}
      <div className="nav-divider" />

      {/* Desktop settings */}
      <div className="hidden px-2 py-1.5 md:block">
        <button
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
          onClick={onShowSettings}
        >
          <Settings className="h-3.5 w-3.5" />
          <span className="text-sm">{t('actions.settings')}</span>
        </button>
      </div>

      {/* Mobile settings */}
      <div className="px-3 pb-3 pt-2 md:hidden">
        <button
          className="flex h-10 w-full items-center gap-3 rounded-xl bg-muted/40 px-3.5 transition-all hover:bg-muted/60 active:scale-[0.98]"
          onClick={onShowSettings}
        >
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-background/80">
            <Settings className="h-4 w-4 text-muted-foreground" />
          </div>
          <span className="text-sm font-normal text-foreground">{t('actions.settings')}</span>
        </button>
      </div>
    </div>
  );
}
