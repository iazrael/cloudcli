import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test } from 'vitest';

import type { Project, RecentConversationListItem } from '@/shared/types';
import SidebarNewConversation from '@/modules/sidebar/SidebarNewConversation';

const t = ((key: string, options?: string | { defaultValue?: string; project?: string }) => {
  const text = typeof options === 'string' ? options : options?.defaultValue ?? key;
  return typeof options === 'object' && options.project ? text.replace('{{project}}', options.project) : text;
}) as unknown as TFunction;

const project = (projectId: string, displayName: string): Project => ({ projectId, displayName, fullPath: `/home/dev/${displayName}` });
const conversation = (sessionId: string, projectId: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId,
  projectDisplayName: projectId,
  sessionTitle: sessionId,
  lastActivity: '2026-12-20T10:00:00.000Z',
});

const api = project('p-api', 'api');
const web = project('p-web', 'web');
const docs = project('p-docs', 'docs');

const startButton = (projectName: string) => screen.getByTitle(`New Session in ${projectName}`);

const renderRow = (overrides: Partial<Parameters<typeof SidebarNewConversation>[0]> = {}) => {
  const started: string[] = [];
  render(
    <SidebarNewConversation
      projects={[api, web, docs]}
      selectedProject={null}
      recentConversations={[]}
      hasLoadedRecentConversations
      onNewSession={(target) => started.push(target.displayName)}
      onShowAllProjects={() => started.push('(all projects)')}
      t={t}
      {...overrides}
    />,
  );
  return started;
};

test('starts a chat in the open project with one click', () => {
  const started = renderRow({ selectedProject: web, recentConversations: [conversation('s1', 'p-docs')] });

  fireEvent.click(startButton('web'));

  assert.deepEqual(started, ['web']);
});

test('with no project open, uses the project of the latest conversation and falls back to first project', () => {
  const first = renderRow({ recentConversations: [conversation('s1', 'p-docs'), conversation('s2', 'p-api')] });
  fireEvent.click(startButton('docs'));
  assert.deepEqual(first, ['docs']);

  const { unmount } = render(
    <SidebarNewConversation
      projects={[api, web, docs]}
      selectedProject={null}
      recentConversations={[conversation('s1', 'p-removed')]}
      hasLoadedRecentConversations
      onNewSession={(target) => first.push(target.displayName)}
      onShowAllProjects={() => {}}
      t={t}
    />,
  );
  fireEvent.click(startButton('api'));
  assert.deepEqual(first, ['docs', 'api']);
  unmount();
});

test('with no project open, waits for recent conversations before naming a project', () => {
  const { rerender } = render(
    <SidebarNewConversation
      projects={[api, web, docs]}
      selectedProject={null}
      recentConversations={[]}
      hasLoadedRecentConversations={false}
      onNewSession={() => {}}
      onShowAllProjects={() => {}}
      t={t}
    />,
  );
  assert.equal(screen.queryByTestId('conversations-new-session'), null);

  rerender(
    <SidebarNewConversation
      projects={[api, web, docs]}
      selectedProject={null}
      recentConversations={[conversation('s1', 'p-docs')]}
      hasLoadedRecentConversations
      onNewSession={() => {}}
      onShowAllProjects={() => {}}
      t={t}
    />,
  );
  assert.ok(startButton('docs'));
});

test('keeps an open project outside the active list as primary target and offers active projects in menu', () => {
  const archived = project('p-archived', 'old-site');
  const started = renderRow({
    selectedProject: archived,
    hasLoadedRecentConversations: false,
    recentConversations: [conversation('s1', 'p-docs')],
  });

  fireEvent.click(startButton('old-site'));
  assert.deepEqual(started, ['old-site']);

  fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));
  assert.deepEqual(screen.getAllByRole('menuitem').map((item) => item.textContent), ['docs', 'api', 'web']);
});

test('keeps overflowing project menu on screen, scrolls inside itself, and closes on page scroll', () => {
  const many = Array.from({ length: 14 }, (_, index) => project(`p-${index}`, `project-${index}`));
  const innerHeight = window.innerHeight;
  window.innerHeight = 375;
  try {
    renderRow({ projects: many, selectedProject: many[0] });
    fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));

    const menu = screen.getByRole('menu');
    assert.equal(menu.style.top, '8px');
    assert.equal(menu.style.maxHeight, '359px');
    assert.match(menu.className, /overflow-y-auto/);

    fireEvent.scroll(menu);
    assert.ok(screen.getByRole('menuitem', { name: 'All projects' }));

    fireEvent.scroll(document);
    assert.equal(screen.queryByRole('menu'), null);
  } finally {
    window.innerHeight = innerHeight;
  }
});

test('caps a flipped-above project menu above the trigger button', () => {
  const innerHeight = window.innerHeight;
  window.innerHeight = 400;
  const origRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => ({
    top: 340, bottom: 376, left: 100, right: 140, width: 40, height: 36, x: 100, y: 340, toJSON: () => {},
  });
  try {
    renderRow({ projects: [api, web, docs], selectedProject: api });
    fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));
    const menu = screen.getByRole('menu');
    const top = Number.parseFloat(menu.style.top);
    const maxHeight = Number.parseFloat(menu.style.maxHeight);
    assert.ok(top + maxHeight <= 340 - 6 + 0.01, `expected menu bottom (${top + maxHeight}) above trigger top`);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origRect;
    window.innerHeight = innerHeight;
  }
});

test('ranks menu projects by recent usage, caps at 10 with All projects, and handles 0/1 projects', () => {
  const many = Array.from({ length: 14 }, (_, index) => project(`p-${index}`, `project-${index}`));
  const started = renderRow({ projects: many, selectedProject: many[0], recentConversations: [conversation('s1', 'p-13')] });

  fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));
  const items = screen.getAllByRole('menuitem');
  assert.equal(items.length, 11);
  assert.equal(items[0].textContent, 'project-13');
  assert.equal(items[10].textContent, 'All projects');

  fireEvent.click(items[10]);
  assert.deepEqual(started, ['(all projects)']);

  const single = render(
    <SidebarNewConversation
      projects={[api]}
      selectedProject={null}
      recentConversations={[]}
      hasLoadedRecentConversations
      onNewSession={() => {}}
      onShowAllProjects={() => {}}
      t={t}
    />,
  );
  assert.equal(single.container.querySelectorAll('button').length, 1);
  single.unmount();

  const empty = render(
    <SidebarNewConversation
      projects={[]}
      selectedProject={null}
      recentConversations={[]}
      hasLoadedRecentConversations
      onNewSession={() => {}}
      onShowAllProjects={() => {}}
      t={t}
    />,
  );
  assert.equal(empty.container.innerHTML, '');
});
