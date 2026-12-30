import assert from 'node:assert/strict';

import { cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, test, vi } from 'vitest';

import GitPanelHeader from '@/modules/git-panel/GitPanelHeader';
import HistoryView from '@/modules/git-panel/history/HistoryView';
import { i18n } from '@/modules/i18n';
import type { ConfirmationRequest, GitCommitSummary, GitRemoteStatus } from '@/shared/types';

afterEach(cleanup);

function renderMobileHeader(remoteStatus: GitRemoteStatus | null) {
  return render(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(GitPanelHeader, {
        isMobile: true,
        currentBranch: 'main',
        localBranches: ['main'],
        remoteBranches: ['main'],
        remoteStatus,
        isLoading: false,
        isCreatingBranch: false,
        isFetching: false,
        isPulling: false,
        isPushing: false,
        isPublishing: false,
        operationError: null,
        onRefresh: () => {},
        onSwitchBranch: async () => true,
        onCreateBranch: async () => true,
        onFetch: async () => {},
        onPull: async () => {},
        onPush: async () => {},
        onPublish: async () => {},
        onClearError: () => {},
        onRequestConfirmation: () => {},
      }),
    ),
  );
}

const sampleCommits: GitCommitSummary[] = [
  {
    hash: 'a1b2c3d4e5f6',
    message: 'feat: latest commit',
    author: 'Tester',
    date: '2026-12-27T02:00:00.000Z',
    refs: ['HEAD -> main'],
  },
  {
    hash: '9f8e7d6c5b4a',
    message: 'fix: older commit',
    author: 'Tester',
    date: '2026-12-27T01:00:00.000Z',
  },
];

test('GitPanelHeader mobile shows distinct fetch/refresh icons, pull/push counts, and no revert button', () => {
  const { getByRole, queryByRole } = renderMobileHeader({
    hasRemote: true,
    hasUpstream: true,
    remoteName: 'origin',
    ahead: 12,
    behind: 3,
    isUpToDate: false,
  });

  const fetchButton = getByRole('button', {
    name: i18n.t('git:header.fetchTitle', { remote: 'origin' }),
  });
  const pullButton = getByRole('button', {
    name: i18n.t('git:header.pullTitle', { n: 3, remote: 'origin' }),
  });
  const pushButton = getByRole('button', {
    name: i18n.t('git:header.pushTitle', { n: 12, remote: 'origin' }),
  });
  const refreshButton = getByRole('button', {
    name: i18n.t('git:header.refreshTitle'),
  });

  assert.equal(pullButton.textContent?.trim(), '3');
  assert.equal(pushButton.textContent?.trim(), '12');

  // Fetch must no longer share the RefreshCw SVG markup with Refresh.
  const fetchSvg = fetchButton.querySelector('svg')?.innerHTML;
  const refreshSvg = refreshButton.querySelector('svg')?.innerHTML;
  assert.ok(fetchSvg);
  assert.ok(refreshSvg);
  assert.notEqual(fetchSvg, refreshSvg);

  // Revert local commit was moved out of the header into HistoryView.
  assert.equal(
    queryByRole('button', { name: i18n.t('git:header.revertTitle') }),
    null,
  );
});

test('HistoryView renders revert button only on latest commit and requests confirmation without toggling diff', async () => {
  const onRevertLocalCommit = vi.fn<() => Promise<void>>(async () => {});
  const onRequestConfirmation = vi.fn<(request: ConfirmationRequest) => void>();
  const onFetchCommitDiff = vi.fn<(commitHash: string) => Promise<void>>(async () => {});

  const { getAllByRole } = render(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(HistoryView, {
        isMobile: true,
        isLoading: false,
        recentCommits: sampleCommits,
        commitDiffs: {},
        wrapText: true,
        isRevertingLocalCommit: false,
        onRevertLocalCommit,
        onRequestConfirmation,
        onFetchCommitDiff,
      }),
    ),
  );

  const revertButtons = getAllByRole('button', {
    name: i18n.t('git:header.revertTitle'),
  });
  assert.equal(revertButtons.length, 1);

  fireEvent.click(revertButtons[0]);

  assert.equal(onFetchCommitDiff.mock.calls.length, 0);
  assert.equal(onRequestConfirmation.mock.calls.length, 1);
  const request = onRequestConfirmation.mock.calls[0][0];
  assert.equal(request.type, 'revertLocalCommit');
  assert.equal(request.message, i18n.t('git:header.confirmRevert'));

  await request.onConfirm();
  assert.equal(onRevertLocalCommit.mock.calls.length, 1);
});

test('HistoryView disables revert button while revert is pending', () => {
  const { getByRole } = render(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(HistoryView, {
        isMobile: true,
        isLoading: false,
        recentCommits: sampleCommits,
        commitDiffs: {},
        wrapText: true,
        isRevertingLocalCommit: true,
        onRevertLocalCommit: async () => {},
        onRequestConfirmation: () => {},
        onFetchCommitDiff: async () => {},
      }),
    ),
  );

  const revertButton = getByRole('button', {
    name: i18n.t('git:header.revertTitle'),
  }) as HTMLButtonElement;
  assert.equal(revertButton.disabled, true);
});

test('HistoryView loads near the bottom, pauses while pending and allows manual retry', () => {
  const onLoadMore = vi.fn();
  const view = (isLoadingMore: boolean, loadFailed: boolean) => React.createElement(
    I18nextProvider,
    { i18n },
    React.createElement(HistoryView, {
      isMobile: true,
      isLoading: false,
      recentCommits: sampleCommits,
      commitDiffs: {},
      wrapText: true,
      isRevertingLocalCommit: false,
      onRevertLocalCommit: async () => {},
      onRequestConfirmation: () => {},
      onFetchCommitDiff: async () => {},
      isLoadingMore,
      loadFailed,
      onLoadMore,
    }),
  );
  const { container, rerender, getByRole } = render(view(false, false));
  const list = container.firstElementChild as HTMLElement;
  Object.defineProperties(list, { scrollHeight: { value: 1500 }, clientHeight: { value: 500 } });
  fireEvent.scroll(list);
  assert.equal(onLoadMore.mock.calls.length, 0);
  list.scrollTop = 900;
  fireEvent.scroll(list);
  assert.equal(onLoadMore.mock.calls.length, 1);
  rerender(view(true, false));
  fireEvent.scroll(list);
  rerender(view(false, true));
  fireEvent.scroll(list);
  assert.equal(onLoadMore.mock.calls.length, 1);
  fireEvent.click(getByRole('button', { name: i18n.t('common:buttons.retry') }));
  assert.equal(onLoadMore.mock.calls.length, 2);
});
