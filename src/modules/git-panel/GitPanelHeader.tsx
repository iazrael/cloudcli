import { AlertCircle, Check, ChevronDown, ChevronRight, CloudDownload, Download, GitBranch, Globe, Plus, RefreshCw, Search, Upload, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ConfirmationRequest, GitRemoteStatus } from '@/shared/types';
import NewBranchModal from '@/modules/git-panel/modals/NewBranchModal';

type GitPanelHeaderProps = {
  isMobile: boolean;
  currentBranch: string;
  localBranches: string[];
  remoteBranches: string[];
  remoteStatus: GitRemoteStatus | null;
  isLoading: boolean;
  isCreatingBranch: boolean;
  isFetching: boolean;
  isPulling: boolean;
  isPushing: boolean;
  isPublishing: boolean;
  operationError: string | null;
  onRefresh: () => void;
  onSwitchBranch: (branchName: string) => Promise<boolean>;
  onCreateBranch: (branchName: string) => Promise<boolean>;
  onFetch: () => Promise<void>;
  onPull: () => Promise<void>;
  onPush: () => Promise<void>;
  onPublish: () => Promise<void>;
  onClearError: () => void;
  onRequestConfirmation: (request: ConfirmationRequest) => void;
};

/** Rendered by GitPanel to host the branch switcher and the fetch/pull/push/publish/refresh actions. */
export default function GitPanelHeader({
  isMobile,
  currentBranch,
  localBranches,
  remoteBranches,
  remoteStatus,
  isLoading,
  isCreatingBranch,
  isFetching,
  isPulling,
  isPushing,
  isPublishing,
  operationError,
  onRefresh,
  onSwitchBranch,
  onCreateBranch,
  onFetch,
  onPull,
  onPush,
  onPublish,
  onClearError,
  onRequestConfirmation,
}: GitPanelHeaderProps) {
  const { t } = useTranslation();
  const [showBranchDropdown, setShowBranchDropdown] = useState(false);
  const [showNewBranchModal, setShowNewBranchModal] = useState(false);
  const [branchSearchQuery, setBranchSearchQuery] = useState('');
  // Tracks whether the user manually expanded the remote section in the switcher dropdown.
  const [isRemoteExpanded, setIsRemoteExpanded] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const branchSearchInputRef = useRef<HTMLInputElement | null>(null);

  // Focus the search box on open; drop any stale query and collapse remotes on close.
  useEffect(() => {
    if (showBranchDropdown) {
      branchSearchInputRef.current?.focus();
    } else {
      setBranchSearchQuery('');
      setIsRemoteExpanded(false);
    }
  }, [showBranchDropdown]);

  const normalizedQuery = branchSearchQuery.trim().toLowerCase();
  const filteredLocalBranches = useMemo(
    () => (normalizedQuery ? localBranches.filter((branch) => branch.toLowerCase().includes(normalizedQuery)) : localBranches),
    [localBranches, normalizedQuery],
  );
  const filteredRemoteBranches = useMemo(
    () => (normalizedQuery ? remoteBranches.filter((branch) => branch.toLowerCase().includes(normalizedQuery)) : remoteBranches),
    [normalizedQuery, remoteBranches],
  );
  // Auto-expand remote matches while searching, or when there are no local branches to show.
  const isRemoteAutoExpanded = Boolean(normalizedQuery) || filteredLocalBranches.length === 0;
  const showRemoteBranches = isRemoteExpanded || isRemoteAutoExpanded;

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setShowBranchDropdown(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const aheadCount = remoteStatus?.ahead ?? 0;
  const behindCount = remoteStatus?.behind ?? 0;
  const remoteName = remoteStatus?.remoteName ?? 'remote';
  const anyPending = isFetching || isPulling || isPushing || isPublishing;

  const requestPullConfirmation = () => {
    onRequestConfirmation({
      type: 'pull',
      message: t('git:header.confirmPull', { count: behindCount, remote: remoteName }),
      onConfirm: onPull,
    });
  };

  const requestPushConfirmation = () => {
    onRequestConfirmation({
      type: 'push',
      message: t('git:header.confirmPush', { count: aheadCount, remote: remoteName }),
      onConfirm: onPush,
    });
  };

  const requestPublishConfirmation = () => {
    onRequestConfirmation({
      type: 'publish',
      message: t('git:header.confirmPublish', { branch: currentBranch, remote: remoteName }),
      onConfirm: onPublish,
    });
  };

  const handleSwitchBranch = async (branchName: string) => {
    try {
      const success = await onSwitchBranch(branchName);
      if (success) setShowBranchDropdown(false);
    } catch (error) {
      console.error('[GitPanelHeader] Failed to switch branch:', error);
    }
  };

  return (
    <>
      {/* Branch row + action buttons */}
      <div className={`flex items-center justify-between border-b border-border/60 ${isMobile ? 'px-3 py-2' : 'px-4 py-3'}`}>
        {/* Branch selector */}
        <div className="relative" ref={dropdownRef}>
          <button
            onClick={() => setShowBranchDropdown((prev) => !prev)}
            className={`flex items-center rounded-lg transition-colors hover:bg-accent ${isMobile ? 'space-x-1 px-2 py-1' : 'space-x-2 px-3 py-1.5'}`}
          >
            <GitBranch className={`text-muted-foreground ${isMobile ? 'h-3 w-3' : 'h-4 w-4'}`} />
            <span className="flex items-center gap-1">
              <span className={`font-medium ${isMobile ? 'text-xs' : 'text-sm'}`}>{currentBranch}</span>
              {remoteStatus?.hasRemote && (
                <span className="flex items-center gap-0.5 text-xs">
                  {aheadCount > 0 && (
                    <span className="text-green-600 dark:text-green-400" title={t('git:header.aheadTitle', { n: aheadCount })}>
                      ↑{aheadCount}
                    </span>
                  )}
                  {behindCount > 0 && (
                    <span className="text-primary" title={t('git:header.behindTitle', { n: behindCount })}>
                      ↓{behindCount}
                    </span>
                  )}
                  {remoteStatus.isUpToDate && (
                    <span className="text-muted-foreground" title={t('git:header.upToDate')}>✓</span>
                  )}
                </span>
              )}
            </span>
            <ChevronDown className={`h-3 w-3 text-muted-foreground transition-transform ${showBranchDropdown ? 'rotate-180' : ''}`} />
          </button>

          {showBranchDropdown && (
            <div className="absolute left-0 top-full z-50 mt-1 w-64 overflow-hidden rounded-xl border border-border bg-card shadow-lg">
              <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <input
                  ref={branchSearchInputRef}
                  type="text"
                  value={branchSearchQuery}
                  onChange={(event) => setBranchSearchQuery(event.target.value)}
                  placeholder={t('git:header.searchBranches')}
                  className="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                {branchSearchQuery && (
                  <button
                    onClick={() => setBranchSearchQuery('')}
                    className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
                    title={t('git:header.clearSearch')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <div className="max-h-64 overflow-y-auto py-1">
                {filteredLocalBranches.length === 0 && filteredRemoteBranches.length === 0 ? (
                  <div className="px-4 py-3 text-center text-sm text-muted-foreground">{t('git:header.noMatchingBranches')}</div>
                ) : (
                  <>
                    {filteredLocalBranches.length > 0 && (
                      <>
                        {filteredRemoteBranches.length > 0 && (
                          <div className="flex items-center justify-between px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                            <span>{t('git:branches.localSection')}</span>
                            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                              {filteredLocalBranches.length}
                            </span>
                          </div>
                        )}
                        {filteredLocalBranches.map((branch) => (
                          <button
                            key={`local:${branch}`}
                            type="button"
                            onClick={() => void handleSwitchBranch(branch)}
                            className={`w-full px-4 py-2 text-left text-sm transition-colors hover:bg-accent ${
                              branch === currentBranch ? 'bg-accent/50 text-foreground' : 'text-muted-foreground'
                            }`}
                          >
                            <span className="flex items-center space-x-2">
                              {branch === currentBranch && <Check className="h-3 w-3 shrink-0 text-primary" />}
                              <span className={`truncate ${branch === currentBranch ? 'font-medium' : ''}`}>{branch}</span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}

                    {filteredRemoteBranches.length > 0 && (
                      <div className={filteredLocalBranches.length > 0 ? 'mt-1 border-t border-border/60 pt-1' : undefined}>
                        {isRemoteAutoExpanded ? (
                          <div className="flex items-center justify-between px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                            <span>{t('git:branches.remoteSection')}</span>
                            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                              {filteredRemoteBranches.length}
                            </span>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setIsRemoteExpanded((prev) => !prev)}
                            aria-expanded={showRemoteBranches}
                            className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                          >
                            <span className="flex items-center gap-1">
                              <ChevronRight className={`h-3 w-3 transition-transform ${showRemoteBranches ? 'rotate-90' : ''}`} />
                              <span>{t('git:branches.remoteSection')}</span>
                            </span>
                            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                              {filteredRemoteBranches.length}
                            </span>
                          </button>
                        )}
                        {showRemoteBranches &&
                          filteredRemoteBranches.map((branch) => (
                            <button
                              key={`remote:${branch}`}
                              type="button"
                              onClick={() => void handleSwitchBranch(branch)}
                              className="w-full px-4 py-2 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            >
                              <span className="flex items-center space-x-2">
                                <Globe className="h-3 w-3 shrink-0 text-muted-foreground/80" />
                                <span className="truncate">{branch}</span>
                              </span>
                            </button>
                          ))}
                      </div>
                    )}
                  </>
                )}
              </div>
              <div className="border-t border-border py-1">
                <button
                  onClick={() => {
                    setShowNewBranchModal(true);
                    setShowBranchDropdown(false);
                  }}
                  className="flex w-full items-center space-x-2 px-4 py-2 text-left text-sm transition-colors hover:bg-accent"
                >
                  <Plus className="h-3 w-3" />
                  <span>{t('git:header.createNewBranch')}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Action buttons */}
        <div className={`flex items-center ${isMobile ? 'gap-1' : 'gap-2'}`}>
          {remoteStatus?.hasRemote && (
            <>
              {!remoteStatus.hasUpstream ? (
                <button
                  onClick={requestPublishConfirmation}
                  disabled={anyPending}
                  className="flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-sm text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  title={t('git:header.publishTitle', { branch: currentBranch, remote: remoteName })}
                  aria-label={t('git:header.publishTitle', { branch: currentBranch, remote: remoteName })}
                >
                  <Upload className={`h-3 w-3 ${isPublishing ? 'animate-pulse' : ''}`} />
                  {!isMobile && <span>{isPublishing ? t('git:header.publishing') : t('git:header.publish')}</span>}
                </button>
              ) : (
                <>
                  {/* Fetch — always visible when remote exists */}
                  <button
                    onClick={() => void onFetch()}
                    disabled={anyPending}
                    className={`flex items-center gap-1 rounded-lg bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 ${
                      isMobile ? 'px-2 py-1 text-xs' : 'px-2.5 py-1 text-sm'
                    }`}
                    title={t('git:header.fetchTitle', { remote: remoteName })}
                    aria-label={t('git:header.fetchTitle', { remote: remoteName })}
                  >
                    <CloudDownload className={`${isMobile ? 'h-3.5 w-3.5' : 'h-3 w-3'} ${isFetching ? 'animate-pulse' : ''}`} />
                    {!isMobile && <span>{isFetching ? t('git:header.fetching') : t('git:header.fetch')}</span>}
                  </button>

                  {behindCount > 0 && (
                    <button
                      onClick={requestPullConfirmation}
                      disabled={anyPending}
                      className={`flex items-center gap-1 rounded-lg bg-green-600 text-white transition-colors hover:bg-green-700 disabled:opacity-50 ${
                        isMobile ? 'px-2 py-1 text-xs font-medium' : 'px-2.5 py-1 text-sm'
                      }`}
                      title={t('git:header.pullTitle', { n: behindCount, remote: remoteName })}
                      aria-label={t('git:header.pullTitle', { n: behindCount, remote: remoteName })}
                    >
                      <Download className={`h-3 w-3 ${isPulling ? 'animate-pulse' : ''}`} />
                      <span>
                        {isMobile
                          ? behindCount
                          : isPulling
                            ? t('git:header.pulling')
                            : t('git:header.pullCount', { n: behindCount })}
                      </span>
                    </button>
                  )}

                  {aheadCount > 0 && (
                    <button
                      onClick={requestPushConfirmation}
                      disabled={anyPending}
                      className={`flex items-center gap-1 rounded-lg bg-orange-600 text-white transition-colors hover:bg-orange-700 disabled:opacity-50 ${
                        isMobile ? 'px-2 py-1 text-xs font-medium' : 'px-2.5 py-1 text-sm'
                      }`}
                      title={t('git:header.pushTitle', { n: aheadCount, remote: remoteName })}
                      aria-label={t('git:header.pushTitle', { n: aheadCount, remote: remoteName })}
                    >
                      <Upload className={`h-3 w-3 ${isPushing ? 'animate-pulse' : ''}`} />
                      <span>
                        {isMobile
                          ? aheadCount
                          : isPushing
                            ? t('git:header.pushing')
                            : t('git:header.pushCount', { n: aheadCount })}
                      </span>
                    </button>
                  )}
                </>
              )}
            </>
          )}

          <button
            onClick={onRefresh}
            disabled={isLoading}
            className={`rounded-lg transition-colors hover:bg-accent ${isMobile ? 'p-1' : 'p-1.5'}`}
            title={t('git:header.refreshTitle')}
            aria-label={t('git:header.refreshTitle')}
          >
            <RefreshCw className={`text-muted-foreground ${isLoading ? 'animate-spin' : ''} ${isMobile ? 'h-3.5 w-3.5' : 'h-4 w-4'}`} />
          </button>
        </div>
      </div>

      {/* Inline error banner */}
      {operationError && (
        <div className="flex items-start gap-2 border-b border-destructive/20 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 leading-snug">{operationError}</span>
          <button
            onClick={onClearError}
            className="shrink-0 rounded p-0.5 hover:bg-destructive/20"
            aria-label={t('git:header.dismissError')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <NewBranchModal
        isOpen={showNewBranchModal}
        currentBranch={currentBranch}
        isCreatingBranch={isCreatingBranch}
        onClose={() => setShowNewBranchModal(false)}
        onCreateBranch={onCreateBranch}
      />
    </>
  );
}
