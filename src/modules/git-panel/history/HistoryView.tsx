import { History, RefreshCw } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ConfirmationRequest, GitDiffMap, GitCommitSummary } from '@/shared/types';
import { computeCommitGraph } from '@/modules/git-panel/utils/commitGraph';
import CommitHistoryItem from '@/modules/git-panel/history/CommitHistoryItem';

type HistoryViewProps = {
  isMobile: boolean;
  isLoading: boolean;
  isLoadingMore?: boolean;
  loadFailed?: boolean;
  onLoadMore?: () => void;
  recentCommits: GitCommitSummary[];
  commitDiffs: GitDiffMap;
  wrapText: boolean;
  isRevertingLocalCommit: boolean;
  onRevertLocalCommit: () => Promise<void>;
  onRequestConfirmation: (request: ConfirmationRequest) => void;
  onFetchCommitDiff: (commitHash: string) => Promise<void>;
};

/** Rendered by GitPanel for the Commits tab, listing recent commits and their diffs. */
export default function HistoryView({
  isMobile,
  isLoading,
  isLoadingMore,
  loadFailed,
  onLoadMore,
  recentCommits,
  commitDiffs,
  wrapText,
  isRevertingLocalCommit,
  onRevertLocalCommit,
  onRequestConfirmation,
  onFetchCommitDiff,
}: HistoryViewProps) {
  const { t } = useTranslation();
  const [expandedCommits, setExpandedCommits] = useState<Set<string>>(new Set());

  // Lane layout for the commit graph; rows align 1:1 with recentCommits.
  // Older API responses without `parents` degrade to plain rows (no strip).
  const graphRows = useMemo(() => {
    if (!recentCommits.some((commit) => commit.parents !== undefined)) {
      return null;
    }
    return computeCommitGraph(recentCommits);
  }, [recentCommits]);

  const toggleCommitExpanded = useCallback(
    (commitHash: string) => {
      const isExpanding = !expandedCommits.has(commitHash);

      setExpandedCommits((previous) => {
        const next = new Set(previous);
        if (next.has(commitHash)) {
          next.delete(commitHash);
        } else {
          next.add(commitHash);
        }
        return next;
      });

      // Load commit diff lazily only the first time a commit is expanded.
      if (isExpanding && !commitDiffs[commitHash]) {
        onFetchCommitDiff(commitHash).catch((err) => {
          console.error('Failed to fetch commit diff:', err);
        });
      }
    },
    [commitDiffs, expandedCommits, onFetchCommitDiff, setExpandedCommits],
  );

  const requestRevertLocalCommitConfirmation = useCallback(() => {
    onRequestConfirmation({
      type: 'revertLocalCommit',
      message: t('git:header.confirmRevert'),
      onConfirm: onRevertLocalCommit,
    });
  }, [onRequestConfirmation, onRevertLocalCommit, t]);

  return (
    <div
      className="flex-1 overflow-y-auto"
      onScroll={({ currentTarget }) => {
        if (isLoadingMore || loadFailed || !onLoadMore) return;
        const remaining = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight;
        if (remaining <= 300) onLoadMore();
      }}
    >
      {isLoading ? (
        <div className="flex h-32 items-center justify-center">
          <RefreshCw className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : recentCommits.length === 0 && !loadFailed ? (
        <div className="flex h-32 flex-col items-center justify-center text-muted-foreground">
          <History className="mb-2 h-10 w-10 opacity-40" />
          <p className="text-sm">{t('git:history.noCommits')}</p>
        </div>
      ) : (
        <div className={isMobile ? 'pb-4' : ''}>
          {recentCommits.map((commit, index) => (
            <CommitHistoryItem
              key={commit.hash}
              commit={commit}
              isExpanded={expandedCommits.has(commit.hash)}
              diff={commitDiffs[commit.hash]}
              isMobile={isMobile}
              wrapText={wrapText}
              graphRow={graphRows?.[index]}
              isRevertingLocalCommit={index === 0 ? isRevertingLocalCommit : undefined}
              onRevertLocalCommit={index === 0 ? requestRevertLocalCommitConfirmation : undefined}
              onToggle={() => toggleCommitExpanded(commit.hash)}
            />
          ))}
          {isLoadingMore && <RefreshCw className="mx-auto my-3 h-5 w-5 animate-spin text-muted-foreground" />}
          {loadFailed && (
            <button type="button" className="w-full py-3 text-sm text-primary" onClick={onLoadMore}>
              {t('common:buttons.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
