import assert from 'node:assert/strict';

import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import type { Project } from '@/shared/types';

vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({
  useCompactSidebar: () => true,
}));

// On the compact card, rename and delete must live behind the single overflow
// menu — the row tap toggles the session list, so the two destructive buttons
// can no longer sit one tap away next to it.
const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project one',
  fullPath: '/tmp/project-1',
};

// The fork passes t as a prop and reads real translations; mirror the
// sidebar locale's wording so role queries match.
const t = ((key: string, opts?: { name?: string }) => {
  if (key === 'projects.optionsTitle') return 'Project options';
  if (key === 'projects.optionsFor') return `Options for ${opts?.name}`;
  if (key === 'projects.renameProject') return 'Rename project';
  if (key === 'projects.deleteProject') return 'Remove project';
  return key;
}) as unknown as TFunction;
const noop = () => {};

const rowProps = (
  overrides: Partial<ComponentProps<typeof SidebarProjectItem>> = {},
): ComponentProps<typeof SidebarProjectItem> => ({
  project: PROJECT,
  selectedProject: null,
  selectedSession: null,
  isExpanded: false,
  isDeleting: false,
  isStarred: false,
  isEditing: false,
  renameDraft: '',
  sessions: [],
  initialSessionsLoaded: false,
  isLoadingMoreSessions: false,
  currentTime: new Date('2026-12-13T00:00:00.000Z'),
  sessionRenameId: null,
  sessionRenameDraft: '',
  onRenameDraftChange: noop,
  onToggleProject: noop,
  onProjectSelect: noop,
  onToggleStarProject: noop,
  onStartEditingProject: noop,
  onCancelEditingProject: noop,
  onSaveProjectName: noop,
  onDeleteProject: noop,
  onSessionSelect: noop,
  onDeleteSession: noop,
  onArchiveSession: () => undefined,
  onLoadMoreSessions: noop,
  activeSessions: new Set(),
  backgroundSessionIds: new Set(),
  attentionSessionIds: new Set(),
  onNewSession: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  selectedSessionIds: null,
  onSetSessionSelection: noop,
  onToggleSessionSelected: noop,
  onCancelSessionSelection: noop,
  onDeleteSelectedSessions: noop,
  t,
  ...overrides,
});

const openMenu = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Options for Project one' }));
  return within(screen.getByRole('menu'));
};

test('the compact card keeps rename and delete behind the overflow menu only', () => {
  render(<SidebarProjectItem {...rowProps()} />);

  // No standalone rename/delete buttons on the card itself.
  assert.equal(screen.queryByRole('button', { name: 'Rename project' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Remove project' }), null);

  const menu = openMenu();
  assert.ok(menu.getByRole('menuitem', { name: 'Rename project' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Remove project' }));
});

test('opening the menu does not toggle the project, tapping the card does', () => {
  const onToggleProject = vi.fn();
  render(<SidebarProjectItem {...rowProps({ onToggleProject })} />);

  openMenu();
  assert.deepEqual(onToggleProject.mock.calls, [], 'the menu trigger must not expand the project');

  // A tap on the row body bubbles to the card root, which owns expansion; the
  // menu header repeats the name, so target the heading, not any text node.
  fireEvent.click(screen.getByRole('heading', { name: 'Project one' }));
  assert.deepEqual(onToggleProject.mock.calls, [[PROJECT.projectId]]);
});

test('rename from the menu starts inline editing on this project', () => {
  const onStartEditingProject = vi.fn();
  render(<SidebarProjectItem {...rowProps({ onStartEditingProject })} />);
  const menu = openMenu();

  fireEvent.click(menu.getByRole('menuitem', { name: 'Rename project' }));
  assert.deepEqual(onStartEditingProject.mock.calls, [[PROJECT]]);
});

test('delete from the menu goes to the caller-owned confirmation flow', () => {
  const onDeleteProject = vi.fn();
  render(<SidebarProjectItem {...rowProps({ onDeleteProject })} />);
  const menu = openMenu();

  fireEvent.click(menu.getByRole('menuitem', { name: 'Remove project' }));
  assert.deepEqual(onDeleteProject.mock.calls, [[PROJECT]]);
});

test('only mounts sticky positioning while the project row is expanded to avoid idle WebKit sticky compositing layers', () => {
  const { container, rerender } = render(<SidebarProjectItem {...rowProps({ isExpanded: false })} />);
  assert.equal(container.querySelector('.sticky'), null);

  rerender(<SidebarProjectItem {...rowProps({ isExpanded: true })} />);
  assert.notEqual(container.querySelector('.sticky'), null);
});
