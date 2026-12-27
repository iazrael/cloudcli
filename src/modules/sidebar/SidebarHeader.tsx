import { CalendarClock, FolderPlus, Plus, RefreshCw, Search, X, PanelLeftClose } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button, Input } from '@/shared/ui';
import { CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { IS_PLATFORM } from '@/shared/utils';
import type { SidebarSearchMode } from '@/shared/types';
import GitHubStarBadge from '@/modules/sidebar/GitHubStarBadge';
import SidebarModeTabs from '@/modules/sidebar/SidebarModeTabs';

const MOD_KEY =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

type SidebarHeaderProps = {
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projectsCount: number;
  runningSessionsCount: number;
  archivedSessionsCount: number;
  isArchivedSessionsLoading: boolean;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateProject: () => void;
  onCollapseSidebar: () => void;
  showTasksHub?: boolean;
  pendingApprovalsCount?: number;
  /** Composer messages waiting for their send time, shown as a second badge. */
  pendingScheduledMessagesCount?: number;
  onOpenTasksHub?: () => void;
  onShowVersionModal?: () => void;
  currentVersion: string;
  t: TFunction;
};

/** Module-level, not a nested render function, so the wordmark is not remounted on every SidebarHeader render. */
function LogoBlock({
  t,
  currentVersion,
  hideVersionWhenNarrow = false,
}: {
  t: TFunction;
  currentVersion: string;
  hideVersionWhenNarrow?: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg bg-primary/90 shadow-sm">
        <svg className="h-3.5 w-3.5 text-primary-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </span>
      <span
        className="truncate text-sm font-bold tracking-tight text-foreground"
        style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
      >
        {t('app.title')}
      </span>
      {!IS_PLATFORM && (
        <span
          className={`flex-shrink-0 text-[10px] font-normal text-muted-foreground/50${hideVersionWhenNarrow ? ' sidebar-version-tag' : ''}`}
        >
          ({`v${currentVersion}`})
        </span>
      )}
    </span>
  );
}

/** Rendered by SidebarContent at the top of the panel for the search box, search-mode tabs, refresh and new-project actions. */
export default function SidebarHeader({
  isPWA,
  isMobile,
  isLoading,
  projectsCount,
  runningSessionsCount,
  archivedSessionsCount,
  isArchivedSessionsLoading,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  onRefresh,
  isRefreshing,
  onCreateProject,
  onCollapseSidebar,
  showTasksHub = false,
  pendingApprovalsCount = 0,
  pendingScheduledMessagesCount = 0,
  onOpenTasksHub,
  onShowVersionModal,
  currentVersion,
  t,
}: SidebarHeaderProps) {
  const showSearchTools = (projectsCount > 0 || runningSessionsCount > 0 || archivedSessionsCount > 0 || isArchivedSessionsLoading) && !isLoading;
  const searchPlaceholder = searchMode === 'bots'
    ? t('search.botsPlaceholder', 'Search bots...')
    : searchMode === 'conversations'
      ? t('search.conversationsPlaceholder')
      : searchMode === 'archived'
        ? t('search.archivedPlaceholder', 'Search archived sessions...')
        : searchMode === 'running'
          ? t('search.runningPlaceholder', 'Search running sessions...')
          : t('projects.searchPlaceholder');

  return (
    <div className="flex-shrink-0">
      {/* Desktop header */}
      <div
        className="sidebar-header-desktop hidden px-3 pb-2 pt-3 md:block"
        style={{}}
      >
        <div className="flex items-center justify-between gap-2">
          {IS_PLATFORM ? (
            <a
              href="https://cloudcli.ai/dashboard"
              className="flex min-w-0 items-center gap-2.5 transition-opacity hover:opacity-80"
              title={t('tooltips.viewEnvironments')}
            >
              <LogoBlock t={t} currentVersion={currentVersion} hideVersionWhenNarrow />
            </a>
          ) : onShowVersionModal ? (
            <button
              type="button"
              onClick={onShowVersionModal}
              aria-haspopup="dialog"
              aria-label={t('tooltips.viewVersion')}
              title={t('tooltips.viewVersion')}
              className="flex min-w-0 items-center rounded-lg text-left transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
            >
              <LogoBlock t={t} currentVersion={currentVersion} hideVersionWhenNarrow />
            </button>
          ) : (
            <LogoBlock t={t} currentVersion={currentVersion} hideVersionWhenNarrow />
          )}

          <div className="flex flex-shrink-0 items-center gap-0.5">
            {showTasksHub && onOpenTasksHub && (
              <Button
                variant="ghost"
                size="sm"
                className="relative h-7 w-6 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                onClick={onOpenTasksHub}
                aria-haspopup="dialog"
                aria-label={t('tooltips.openTasksHub')}
                title={t('tooltips.openTasksHub')}
              >
                <CalendarClock className="h-3.5 w-3.5" />
                {pendingApprovalsCount > 0 && (
                  <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-orange-600 px-1 text-[9px] font-semibold tabular-nums leading-none text-white">
                    <span className="sr-only">{t('common:execution.waiting_approval')}</span>
                    {pendingApprovalsCount}
                  </span>
                )}
                {pendingScheduledMessagesCount > 0 && (
                  <span className="absolute -left-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-sky-600 px-1 text-[9px] font-semibold tabular-nums leading-none text-white">
                    <span className="sr-only">{t('tasksHub.pendingMessages')}</span>
                    {pendingScheduledMessagesCount}
                  </span>
                )}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-6 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onRefresh}
              disabled={isRefreshing}
              title={t('tooltips.refresh')}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  isRefreshing ? 'animate-spin' : ''
                }`}
              />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-6 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onCreateProject}
              title={t('tooltips.createProject')}
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-6 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onCollapseSidebar}
              title={t('tooltips.hideSidebar')}
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <GitHubStarBadge />

        {/* Search bar */}
        {showSearchTools && (
          <div className="mt-2.5 space-y-2">
            {/* Search mode toggle */}
            <SidebarModeTabs
              searchMode={searchMode}
              onSearchModeChange={onSearchModeChange}
              runningSessionsCount={runningSessionsCount}
              t={t}
            />
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/50" />
              <Input
                type="text"
                placeholder={searchPlaceholder}
                value={searchFilter}
                onChange={(event) => onSearchFilterChange(event.target.value)}
                className="nav-search-input h-9 rounded-xl border-0 pl-9 pr-14 text-sm transition-all duration-200 placeholder:text-muted-foreground/40 focus-visible:ring-0 focus-visible:ring-offset-0"
              />
              {searchFilter ? (
                <button
                  onClick={onClearSearchFilter}
                  aria-label={t('tooltips.clearSearch')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-0.5 hover:bg-accent"
                >
                  <X className="h-3 w-3 text-muted-foreground" />
                </button>
              ) : (
                <kbd
                  aria-hidden
                  title={t('tooltips.openCommandPalette')}
                  className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground md:inline-flex"
                >
                  {MOD_KEY}
                  <span>K</span>
                </kbd>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Desktop divider */}
      <div className="nav-divider hidden md:block" />

      {/* Mobile header */}
      <div
        className="p-3 pb-2 md:hidden"
        style={isPWA && isMobile ? { paddingTop: '16px' } : {}}
      >
        <div className="flex items-center justify-between">
          {IS_PLATFORM ? (
            <a
              href="https://cloudcli.ai/dashboard"
              className="flex min-w-0 items-center gap-2.5 transition-opacity active:opacity-70"
              title={t('tooltips.viewEnvironments')}
            >
              <LogoBlock t={t} currentVersion={currentVersion} />
            </a>
          ) : onShowVersionModal ? (
            <button
              type="button"
              onClick={onShowVersionModal}
              aria-haspopup="dialog"
              aria-label={t('tooltips.viewVersion')}
              title={t('tooltips.viewVersion')}
              className="flex min-w-0 items-center rounded-lg text-left transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
            >
              <LogoBlock t={t} currentVersion={currentVersion} />
            </button>
          ) : (
            <LogoBlock t={t} currentVersion={currentVersion} />
          )}

          <div className="flex flex-shrink-0 gap-1.5">
            {showTasksHub && onOpenTasksHub && (
              <button
                type="button"
                className="relative flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground transition-all active:scale-95"
                onClick={onOpenTasksHub}
                aria-haspopup="dialog"
                aria-label={t('tooltips.openTasksHub')}
                title={t('tooltips.openTasksHub')}
              >
                <CalendarClock className="h-4 w-4" />
                {pendingApprovalsCount > 0 && (
                  <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-orange-600 px-1 text-[10px] font-semibold tabular-nums leading-none text-white">
                    <span className="sr-only">{t('common:execution.waiting_approval')}</span>
                    {pendingApprovalsCount}
                  </span>
                )}
                {pendingScheduledMessagesCount > 0 && (
                  <span className="absolute -left-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-sky-600 px-1 text-[10px] font-semibold tabular-nums leading-none text-white">
                    <span className="sr-only">{t('tasksHub.pendingMessages')}</span>
                    {pendingScheduledMessagesCount}
                  </span>
                )}
              </button>
            )}
            <button
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 transition-all active:scale-95"
              onClick={onRefresh}
              disabled={isRefreshing}
            >
              <RefreshCw className={`h-4 w-4 text-muted-foreground ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
            <button
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/90 text-primary-foreground transition-all active:scale-95"
              onClick={onCreateProject}
            >
              <FolderPlus className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Mobile search */}
        {showSearchTools && (
          <div className="mt-2.5 space-y-2">
            <SidebarModeTabs
              searchMode={searchMode}
              onSearchModeChange={onSearchModeChange}
              runningSessionsCount={runningSessionsCount}
              t={t}
            />
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/50" />
              <Input
                type="text"
                placeholder={searchPlaceholder}
                value={searchFilter}
                onChange={(event) => onSearchFilterChange(event.target.value)}
                className="nav-search-input h-10 rounded-xl border-0 pl-10 pr-9 text-sm transition-all duration-200 placeholder:text-muted-foreground/40 focus-visible:ring-0 focus-visible:ring-offset-0"
              />
              {searchFilter && (
                <button
                  onClick={onClearSearchFilter}
                  aria-label={t('tooltips.clearSearch')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 hover:bg-accent"
                >
                  <X className="h-3.5 w-3.5 text-muted-foreground" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Mobile divider */}
      <div className="nav-divider md:hidden" />
    </div>
  );
}
