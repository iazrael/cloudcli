import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import React from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, test, vi } from 'vitest';

import BranchesView from '@/modules/git-panel/branches/BranchesView';
import GitPanelHeader from '@/modules/git-panel/GitPanelHeader';
import { i18n } from '@/modules/i18n';

afterEach(cleanup);

type BranchesViewOverrides = {
  localBranches?: string[];
  remoteBranches?: string[];
  currentBranch?: string;
};

function renderBranchesView(overrides: BranchesViewOverrides = {}) {
  return render(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(BranchesView, {
        isMobile: false,
        isLoading: false,
        currentBranch: overrides.currentBranch ?? 'main',
        localBranches: overrides.localBranches ?? ['main', 'feat/local-work'],
        remoteBranches: overrides.remoteBranches ?? ['release/v1', 'release/v2'],
        remoteStatus: null,
        isCreatingBranch: false,
        onSwitchBranch: async () => true,
        onCreateBranch: async () => true,
        onDeleteBranch: async () => true,
        onRequestConfirmation: () => {},
      }),
    ),
  );
}

type HeaderOverrides = {
  localBranches?: string[];
  remoteBranches?: string[];
  currentBranch?: string;
  onSwitchBranch?: (branchName: string) => Promise<boolean>;
};

function renderHeader(overrides: HeaderOverrides = {}) {
  const onSwitchBranch = overrides.onSwitchBranch ?? vi.fn<(branchName: string) => Promise<boolean>>(async () => true);
  const rendered = render(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(GitPanelHeader, {
        isMobile: false,
        currentBranch: overrides.currentBranch ?? 'main',
        localBranches: overrides.localBranches ?? ['main', 'feat/local-work'],
        remoteBranches: overrides.remoteBranches ?? ['release/v1', 'release/v2'],
        remoteStatus: null,
        isLoading: false,
        isCreatingBranch: false,
        isFetching: false,
        isPulling: false,
        isPushing: false,
        isPublishing: false,
        isRevertingLocalCommit: false,
        operationError: null,
        onRefresh: () => {},
        onRevertLocalCommit: async () => {},
        onSwitchBranch,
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

  return { ...rendered, onSwitchBranch };
}

function findRemoteToggleButton(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector('button[aria-expanded]');
}

test('BranchesView collapses remote branches by default and toggles on click', () => {
  const { container, queryByText } = renderBranchesView();

  assert.ok(queryByText('main'));
  assert.ok(queryByText('feat/local-work'));
  assert.equal(queryByText('release/v1'), null);
  assert.equal(queryByText('release/v2'), null);

  const toggle = findRemoteToggleButton(container);
  assert.ok(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.match(toggle.textContent ?? '', /2/);

  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(queryByText('release/v1'));
  assert.ok(queryByText('release/v2'));

  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(queryByText('release/v1'), null);
});

test('BranchesView auto-expands remote matches during search and restores prior state when cleared', () => {
  const { container, getByPlaceholderText, queryByText } = renderBranchesView();
  const searchInput = getByPlaceholderText(i18n.t('git:branches.searchBranches'));

  // Starts collapsed; searching a remote branch reveals it automatically.
  fireEvent.change(searchInput, { target: { value: 'release' } });
  assert.ok(queryByText('release/v1'));
  assert.ok(queryByText('release/v2'));
  assert.equal(queryByText('main'), null);
  assert.equal(findRemoteToggleButton(container), null);

  // Clearing search restores collapsed state.
  fireEvent.change(searchInput, { target: { value: '' } });
  assert.equal(queryByText('release/v1'), null);
  const toggle = findRemoteToggleButton(container);
  assert.ok(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  // If the user manually expanded before searching, clearing keeps it expanded.
  fireEvent.click(toggle);
  assert.ok(queryByText('release/v1'));
  fireEvent.change(searchInput, { target: { value: 'v2' } });
  assert.equal(queryByText('release/v1'), null);
  assert.ok(queryByText('release/v2'));
  fireEvent.change(searchInput, { target: { value: '' } });
  assert.ok(queryByText('release/v1'));
  assert.ok(queryByText('release/v2'));

  // Unmatched query renders empty state.
  fireEvent.change(searchInput, { target: { value: 'does-not-exist' } });
  assert.ok(queryByText(i18n.t('git:branches.noMatch')));
});

test('BranchesView shows remote branches directly when no local branches exist', () => {
  const { container, queryByText } = renderBranchesView({
    localBranches: [],
    remoteBranches: ['origin-only'],
  });

  assert.ok(queryByText('origin-only'));
  assert.equal(findRemoteToggleButton(container), null);
});

test('GitPanelHeader collapses remote branches in dropdown, switches on click, and resets on close', async () => {
  const onSwitchBranch = vi.fn<(branchName: string) => Promise<boolean>>(async () => true);
  const { container, getByText, queryByText } = renderHeader({ onSwitchBranch });

  // Open switcher dropdown.
  const trigger = getByText('main').closest('button');
  assert.ok(trigger);
  fireEvent.click(trigger);

  assert.ok(queryByText('feat/local-work'));
  assert.equal(queryByText('release/v1'), null);

  const toggle = findRemoteToggleButton(container);
  assert.ok(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(queryByText('release/v1'));

  // Clicking a remote branch triggers switch and closes the dropdown.
  fireEvent.click(getByText('release/v1'));
  await waitFor(() => {
    assert.deepEqual(onSwitchBranch.mock.calls, [['release/v1']]);
    assert.equal(queryByText('feat/local-work'), null);
  });

  // Reopening the dropdown starts collapsed again.
  fireEvent.click(trigger);
  assert.equal(queryByText('release/v1'), null);
  const reopenedToggle = findRemoteToggleButton(container);
  assert.ok(reopenedToggle);
  assert.equal(reopenedToggle.getAttribute('aria-expanded'), 'false');
});

test('GitPanelHeader auto-expands remote matches on search and shows empty state when unmatched', () => {
  const { container, getByPlaceholderText, getByText, queryByText } = renderHeader();

  const trigger = getByText('main').closest('button');
  assert.ok(trigger);
  fireEvent.click(trigger);

  const searchInput = getByPlaceholderText(i18n.t('git:header.searchBranches'));
  fireEvent.change(searchInput, { target: { value: 'v2' } });
  assert.ok(queryByText('release/v2'));
  assert.equal(queryByText('release/v1'), null);
  assert.equal(findRemoteToggleButton(container), null);

  // Clearing search collapses remotes again.
  fireEvent.change(searchInput, { target: { value: '' } });
  assert.equal(queryByText('release/v2'), null);

  // Unmatched query renders empty state.
  fireEvent.change(searchInput, { target: { value: 'nope' } });
  assert.ok(queryByText(i18n.t('git:header.noMatchingBranches')));
});

test('GitPanelHeader shows remote branches directly when no local branches exist', () => {
  const { container, getByText, queryByText } = renderHeader({
    currentBranch: 'detached',
    localBranches: [],
    remoteBranches: ['origin-only'],
  });

  const trigger = getByText('detached').closest('button');
  assert.ok(trigger);
  fireEvent.click(trigger);

  assert.ok(queryByText('origin-only'));
  assert.equal(findRemoteToggleButton(container), null);
});
