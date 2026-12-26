import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import React from 'react';
import { test } from 'vitest';

import type { Project, SessionWithProvider, SidebarProjectListProps } from '@/shared/types';
import { ThemeProvider } from '@/shared/context/ThemeContext';

/**
 * Bot-bound session rows carry an origin marker next to the title: IM-channel
 * sessions show their platform's brand icon, other Bot sessions the generic
 * Bot icon, plain sessions none. The marker renders in the Projects tree and
 * inside Bot cards (nested) alike, so a WeChat DM is recognizable there too.
 * The accessible label comes from the `sessionOrigin.*` keys, and the test's `t`
 * returns the key, so the assertions look for the key rather than a translation.
 */

const { default: SidebarSessionItem } = await import('@/modules/sidebar/SidebarSessionItem');

const t = ((key: string) => key) as unknown as SidebarProjectListProps['t'];
const NOW = new Date('2026-08-21T10:00:00.000Z');
const noop = () => {};

const PROJECT = { projectId: 'project-1', name: 'project-1', displayName: 'project one', fullPath: '/tmp/project-1', sessions: [] } as unknown as Project;

const renderRow = (sessionOverrides: Partial<SessionWithProvider>, nested = false) => {
  const session = {
    id: 's1',
    summary: 'WeChat · DM',
    lastActivity: '2026-08-21T09:59:00.000Z',
    __provider: 'claude',
    ...sessionOverrides,
  } as unknown as SessionWithProvider;
  return render(
    <ThemeProvider>
      <SidebarSessionItem
        project={PROJECT}
        session={session}
        selectedSession={null}
        isProcessing={false}
        hasBackgroundWork={false}
        needsAttention={false}
        currentTime={NOW}
        isEditing={false}
        renameDraft=""
        onRenameDraftChange={noop}
        onStartEditingSession={noop}
        onCancelEditingSession={noop}
        onSaveEditingSession={noop}
        onProjectSelect={noop}
        onSessionSelect={noop}
        onDeleteSession={noop}
        onArchiveSession={() => undefined}
        isSelecting={false}
        isChecked={false}
        onToggleSessionSelected={noop}
        nested={nested}
        t={t}
      />
    </ThemeProvider>,
  );
};

test('an IM-channel Bot session is marked with its platform icon instead of the Bot icon', () => {
  const { container } = renderRow({ botId: 'bot-1', imChannelType: 'weixin' });

  assert.ok(container.querySelector('[aria-label="sessionOrigin.weixin"]'), 'the WeChat brand icon renders');
  assert.equal(container.querySelector('[aria-label="sessionOrigin.bot"]'), null, 'the generic Bot icon is replaced');
});

test('a Slack-channel Bot session is marked with the Slack icon', () => {
  const { container } = renderRow({ botId: 'bot-1', imChannelType: 'slack' });

  assert.ok(container.querySelector('[aria-label="sessionOrigin.slack"]'));
});

test('a scheduled-job Bot session is marked with the clock icon instead of the Bot icon', () => {
  const { container } = renderRow({ botId: 'bot-1', scheduledJobId: 'job-1' });

  assert.ok(container.querySelector('[aria-label="sessionOrigin.scheduledJob"]'), 'the clock icon renders');
  assert.equal(container.querySelector('[aria-label="sessionOrigin.bot"]'), null, 'the generic Bot icon is replaced');
});

test('the IM platform icon outranks the scheduled-job clock when both are set', () => {
  const { container } = renderRow({ botId: 'bot-1', scheduledJobId: 'job-1', imChannelType: 'weixin' });

  assert.ok(container.querySelector('[aria-label="sessionOrigin.weixin"]'));
  assert.equal(container.querySelector('[aria-label="sessionOrigin.scheduledJob"]'), null);
});

test('a Bot session without an IM channel keeps the generic Bot icon', () => {
  const { container } = renderRow({ botId: 'bot-1' });

  assert.ok(container.querySelector('[aria-label="sessionOrigin.bot"]'));
  assert.equal(container.querySelector('[aria-label="sessionOrigin.weixin"]'), null);
  assert.equal(container.querySelector('[aria-label="sessionOrigin.slack"]'), null);
});

test('a plain session carries no origin marker', () => {
  const { container } = renderRow({});

  assert.equal(container.querySelector('[aria-label="sessionOrigin.bot"]'), null);
  assert.equal(container.querySelector('[aria-label="sessionOrigin.weixin"]'), null);
  assert.equal(container.querySelector('[aria-label="sessionOrigin.slack"]'), null);
  assert.equal(container.querySelector('[aria-label="sessionOrigin.scheduledJob"]'), null);
});

test('the origin marker also renders inside a Bot card (nested)', () => {
  const { container } = renderRow({ botId: 'bot-1', imChannelType: 'slack' }, true);

  assert.ok(container.querySelector('[aria-label="sessionOrigin.slack"]'), 'the marker ignores nested');
});
