import { Settings, ArrowUpCircle, AlertTriangle } from 'lucide-react';
import type { TFunction } from 'i18next';

import type { ReleaseInfo, SystemUpdateController } from '@/shared/types';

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
  // An install with a deployable source repository keeps a standing entry, so
  // "merge to main, then deploy from the phone" always has a place to click;
  // it highlights only when there is something to deploy or a job is running.
  const deployEntry = selfUpdate.deployConfigured;
  const showUpdateEntry = updateAvailable || deployEntry;
  const highlighted = updateAvailable || selfUpdate.updateAvailable || selfUpdate.isUpdating;
  const isFixedRuntime = selfUpdate.status?.installStrategy === 'fixed-runtime' || deployEntry;
  const deployUnsupported = deployEntry && selfUpdate.status !== null && !selfUpdate.status.supported;
  // A checkout that can update itself says what the update does; a configured
  // fixed-runtime install names its deploy state (or configuration issue);
  // others name the upstream release.
  const updateTitle = selfUpdate.isUpdating
    ? t('version.updating')
    : selfUpdate.updateAvailable
      ? isFixedRuntime
        ? t('version.deployAvailable')
        : selfUpdate.status?.availableMode === 'pull'
          ? t('version.commitsBehind', { count: selfUpdate.status.behind })
          : t('version.rebuildAvailable')
      : deployUnsupported
        ? t('version.deployUnavailable')
        : deployEntry
          ? t('version.deployUpToDate', { version: selfUpdate.status?.repoVersion ?? '—' })
          : releaseInfo?.title || `v${latestVersion}`;
  const updateHint = t(selfUpdate.isUpdating
    ? 'version.viewProgress'
    : selfUpdate.updateAvailable
      ? isFixedRuntime ? 'version.deployActionHint' : 'version.updateAvailable'
      : deployEntry ? 'version.deployOpenHint' : 'version.updateAvailable');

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
              onClick={onShowVersionModal}
            >
              <div className="relative flex-shrink-0">
                <ArrowUpCircle className={`h-4 w-4 ${highlighted ? 'text-blue-500 dark:text-blue-400' : 'text-muted-foreground'}`} />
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
              onClick={onShowVersionModal}
            >
              <div className="relative flex-shrink-0">
                <ArrowUpCircle className={`h-4 w-4 ${highlighted ? 'text-blue-500 dark:text-blue-400' : 'text-muted-foreground'}`} />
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
