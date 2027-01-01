import assert from 'node:assert/strict';

import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SidebarContent from '@/modules/sidebar/SidebarContent';

vi.mock('@/modules/sidebar/SidebarHeader', () => ({ default: () => null }));
vi.mock('@/modules/sidebar/SidebarFooter', () => ({ default: () => null }));

type SidebarProps = ComponentProps<typeof SidebarContent>;

const t = ((key: string, options?: string) => (
  typeof options === 'string' ? options : key
)) as unknown as TFunction;

const noop = () => {};

test('archive disclosures hide only their own sessions and keep workspace restore accessible', () => {
  const onRestoreArchivedProject = vi.fn();
  const onRestoreArchivedSession = vi.fn();
  const onDeleteArchivedProject = vi.fn();
  const props: SidebarProps = {
    isPWA: false,
    isMobile: false,
    isLoading: false,
    projects: [],
    sortedProjects: [],
    runningSessionsCount: 0,
    archivedProjects: [
      {
        projectId: 'saved',
        displayName: 'Saved workspace',
        fullPath: '/tmp/saved',
        isArchived: true,
        sessions: [{ id: 'saved-session', summary: 'Workspace session' }],
      },
      {
        projectId: 'empty',
        displayName: 'Empty workspace',
        fullPath: '/tmp/empty',
        isArchived: true,
      },
    ],
    archivedSessions: [{
      sessionId: 'archived-session',
      provider: 'codex',
      projectId: null,
      projectPath: '/tmp/project with spaces',
      projectDisplayName: 'Open workspace',
      sessionTitle: 'Individually archived session',
      createdAt: null,
      updatedAt: null,
      lastActivity: null,
      isProjectArchived: false,
    }],
    archivedSessionsCount: 3,
    isArchivedSessionsLoading: false,
    recentConversations: [],
    recentConversationsTotal: 0,
    recentConversationsHasMore: false,
    isRecentConversationsLoading: false,
    isLoadingMoreRecentConversations: false,
    recentConversationsError: false,
    hasRecentConversationsSettled: true,
    searchFilter: '',
    onSearchFilterChange: noop,
    onClearSearchFilter: noop,
    searchMode: 'archived',
    onSearchModeChange: noop,
    conversationResults: null,
    isSearching: false,
    searchProgress: null,
    onRestoreArchivedProject,
    onDeleteArchivedProject,
    onLoadMoreRecentConversations: noop,
    onRetryRecentConversations: noop,
    onArchivedSessionClick: noop,
    onRestoreArchivedSession,
    onDeleteArchivedSession: noop,
    onConversationResultClick: noop,
    onRefresh: noop,
    isRefreshing: false,
    onCreateProject: noop,
    onCollapseSidebar: noop,
    updateAvailable: false,
    selfUpdate: {
      status: null, updateAvailable: false, deployConfigured: false, isUpdating: false, reloadAvailable: false, isChecking: false,
      checkNow: async () => null, reload: async () => null,
    },
    restartRequired: false,
    releaseInfo: null,
    latestVersion: null,
    currentVersion: '',
    onShowVersionModal: noop,
    onShowSettings: noop,
    projectListProps: { activeRename: null, currentTime: new Date() } as SidebarProps['projectListProps'],
    t,
  };
  const { rerender } = render(<SidebarContent {...props} />);

  // This fork folds the disclosure into the card header itself: the header
  // button carries aria-expanded, there is no aria-controls region, and a
  // session row's accessible name is its title (the provider renders as a
  // logo). The header also keeps the project path visible while collapsed.
  const toggleFor = (name: string) => {
    const heading = screen.getByRole('heading', { name });
    const header = heading.closest('section')!.querySelector('button[aria-expanded]');
    assert.ok(header);
    return header as HTMLElement;
  };
  const sessionButton = (name: string | RegExp) =>
    screen.queryByRole('button', { name })
    ?? (screen.queryByText(name as string)?.closest('button') ?? null);

  const savedToggle = toggleFor('Saved workspace');
  const openToggle = toggleFor('Open workspace');
  assert.equal(savedToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(openToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(sessionButton(/^Workspace session/));
  assert.ok(sessionButton(/^Individually archived session/));
  assert.equal(toggleFor === null, false);
  assert.equal(heading('Empty workspace').closest('section')!.querySelector('button[aria-expanded]'), null);

  fireEvent.click(savedToggle);
  assert.equal(savedToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(sessionButton(/^Workspace session/), null);
  assert.ok(screen.getByText('/tmp/saved'));
  fireEvent.click(screen.getByRole('button', { name: 'Restore workspace: Saved workspace' }));
  assert.deepEqual(onRestoreArchivedProject.mock.calls, [['saved']]);
  assert.ok(sessionButton(/^Individually archived session/));

  fireEvent.click(openToggle);
  assert.equal(sessionButton(/^Individually archived session/), null);
  assert.equal(screen.queryByRole('button', { name: 'Restore session: Individually archived session' }), null);
  rerender(<SidebarContent {...props} archivedProjects={[]} searchFilter="open" />);
  rerender(<SidebarContent {...props} />);
  assert.equal(toggleFor('Saved workspace').getAttribute('aria-expanded'), 'false');
  fireEvent.click(toggleFor('Open workspace'));
  fireEvent.click(screen.getByRole('button', { name: 'Restore session: Individually archived session' }));
  assert.deepEqual(onRestoreArchivedSession.mock.calls, [['archived-session']]);
  fireEvent.click(toggleFor('Saved workspace'));
  assert.ok(sessionButton(/^Workspace session/));
});

function heading(name: string) {
  return screen.getByRole('heading', { name }) as HTMLElement;
}
