import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';
import type { NavigateFunction } from 'react-router-dom';

import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import type { AppTab } from '@/shared/types';

/**
 * Regression guard for "查看会话" landing on the chat view: panels that host
 * the jump (executions, scheduled jobs) are full-page tabs, so navigating the
 * route alone left the user staring at the task list with the session swapped
 * underneath. The region must surface the chat tab for the same trio of tabs
 * handleSessionSelect already resets.
 */

type MainState = {
  activeTab: AppTab;
  setActiveTab: (tab: AppTab) => void;
  [key: string]: unknown;
};

// ProjectMainRegion reads only the main slice; the crafted state stands in for the provider.
const mainState: { current: MainState } = { current: { activeTab: 'chat', setActiveTab: () => undefined } };

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectMainState: () => mainState.current,
}));

// The real WorkspaceMain drags in the whole chat tree; capture the navigation
// callback through a stub button instead of rendering it.
vi.mock('@/modules/project-workspace/WorkspaceMain', () => ({
  default: (props: { onNavigateToSession: (sessionId: string) => void }) => (
    <button type="button" onClick={() => props.onNavigateToSession('session-9')}>jump</button>
  ),
}));

function renderRegion(activeTab: AppTab, setActiveTab: (tab: AppTab) => void, navigate: NavigateFunction) {
  mainState.current = { activeTab, setActiveTab };
  return render(
    <ProjectMainRegion isMobile={false} ws={null} sendMessage={() => undefined} navigate={navigate} />,
  );
}

test('navigating to a session from a full-page tab switches back to the chat tab', () => {
  const setActiveTab = vi.fn();
  const navigate = vi.fn();
  renderRegion('executions', setActiveTab, navigate);

  fireEvent.click(screen.getByRole('button', { name: 'jump' }));

  assert.deepEqual(setActiveTab.mock.calls, [['chat']]);
  assert.deepEqual(navigate.mock.calls, [['/session/session-9', { replace: false }]]);
});

test('navigating to a session while already on the chat tab keeps the tab untouched', () => {
  const setActiveTab = vi.fn();
  const navigate = vi.fn();
  renderRegion('chat', setActiveTab, navigate);

  fireEvent.click(screen.getByRole('button', { name: 'jump' }));

  assert.equal(setActiveTab.mock.calls.length, 0);
  assert.deepEqual(navigate.mock.calls, [['/session/session-9', { replace: false }]]);
});
