import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { api } from '@/shared/api';
import type { ProjectSession, ScheduledJob } from '@/shared/types';
import ScheduledJobsPanel from '@/modules/scheduled-jobs/ScheduledJobsPanel';

// cmdk relies on ResizeObserver and scrollIntoView when rendering searchable pickers under jsdom.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));

function okResponse(data: unknown): Response {
  return { ok: true, json: async () => ({ success: true, data }) } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  // The delayed-messages section loads on every panel mount; tests that care
  // override this with their own pending list.
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse([]));
});

const NEW_JOB: ScheduledJob = {
  id: 'job-new-panel',
  name: 'Panel New Job',
  provider: 'claude',
  projectPath: '/workspace/a',
  sessionId: null,
  sessionMode: 'new',
  rotateAfterDays: null,
  prompt: 'check panel',
  options: { model: 'reasoner', effort: 'high', permissionMode: 'auto' },
  cronExpression: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  runAt: null,
  enabled: true,
  nextRunAt: '2027-03-05T01:00:00.000Z',
  lastRunAt: null,
  lastStatus: null,
  createdAt: '2026-12-20T00:00:00.000Z',
};

const BOUND_JOB: ScheduledJob = {
  ...NEW_JOB,
  id: 'job-bound-panel',
  name: 'Panel Bound Job',
  sessionMode: 'reuse',
  sessionId: 'sess-claude',
  options: { permissionMode: 'default' },
};

function stubCatalogAndCapabilities() {
  vi.spyOn(api.providers, 'models').mockImplementation(async () => okResponse({
    models: {
      OPTIONS: [
        { value: 'reasoner', label: 'Reasoner', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
        { value: 'plain', label: 'Plain' },
      ],
    },
  }));
  vi.spyOn(api.providers, 'capabilities').mockImplementation(async () => okResponse({
    providers: [
      { provider: 'claude', permissionModes: ['default', 'auto', 'bypassPermissions'] },
      { provider: 'codex', permissionModes: ['default', 'bypassPermissions'] },
    ],
  }));
}

test('each job row shows the provider logo in front of its name', async () => {
  stubCatalogAndCapabilities();
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([NEW_JOB, BOUND_JOB]));

  const { container } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /Reasoner/));
  const newRow = Array.from(container.querySelectorAll('li'))
    .find((node) => (node.textContent ?? '').includes('Panel New Job'));
  assert.ok(newRow);
  assert.ok(newRow.querySelector('svg[aria-label="Claude"]'));
  // Active providers rely on the logo instead of repeating lowercase provider text,
  // and render catalog model labels and localized permission labels instead of raw keys.
  assert.equal((newRow.textContent ?? '').includes('claude ·'), false);
  assert.match(newRow.textContent ?? '', /Reasoner/);
  const modelMeta = newRow.querySelector('span[title="reasoner"]');
  assert.ok(modelMeta);
  assert.equal(modelMeta.querySelector('svg'), null);
  assert.equal((newRow.textContent ?? '').includes('permissionMode'), false);

  const boundRow = Array.from(container.querySelectorAll('li'))
    .find((node) => (node.textContent ?? '').includes('Panel Bound Job'));
  assert.ok(boundRow);
  assert.equal((boundRow.textContent ?? '').includes('form.boundModel'), false);
  assert.equal(boundRow.querySelector('span[title="reasoner"]'), null);
});

test('editing switches to the form subview and returns via back, cancel, or Escape while restoring scroll', async () => {
  stubCatalogAndCapabilities();
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([NEW_JOB, BOUND_JOB]));

  const { container, getAllByRole, getByRole } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /Panel Bound Job/));

  const scrollContainer = container.firstElementChild as HTMLDivElement;
  scrollContainer.scrollTop = 240;

  fireEvent.click(getAllByRole('button', { name: /job\.edit|edit|编辑/i })[1]);

  // The panel swaps to the dedicated form subview: none of the list rows remain mounted.
  await waitFor(() => {
    const nameInput = container.querySelector('input') as HTMLInputElement | null;
    assert.equal(nameInput?.value, 'Panel Bound Job');
  });
  assert.equal(container.querySelectorAll('li').length, 0);
  assert.equal((container.textContent ?? '').includes('panel.empty'), false);

  // Clicking the subview back button returns to the list and restores scrollTop.
  fireEvent.click(getByRole('button', { name: /navigation\.back|back|返回/i }));
  await waitFor(() => assert.equal(container.querySelectorAll('li').length, 2));
  assert.equal((container.firstElementChild as HTMLDivElement).scrollTop, 240);

  // Escape dismisses the edit subview instead of leaving the user stuck or closing an outer modal first.
  fireEvent.click(getAllByRole('button', { name: /job\.edit|edit|编辑/i })[0]);
  await waitFor(() => {
    const nameInput = container.querySelector('input') as HTMLInputElement | null;
    assert.equal(nameInput?.value, 'Panel New Job');
  });
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => assert.equal(container.querySelectorAll('li').length, 2));
});

test('allProjects edit subview shows the owning project label in the header', async () => {
  stubCatalogAndCapabilities();
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([NEW_JOB]));

  const { container, getByRole } = render(
    <ScheduledJobsPanel
      allProjects
      embedded
      allowCreate={false}
      projects={[{ projectId: 'proj-alpha', name: 'alpha', displayName: 'Alpha Repo', fullPath: '/workspace/a', path: '/workspace/a' }]}
    />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /Panel New Job/));
  fireEvent.click(getByRole('button', { name: /job\.edit|edit|编辑/i }));

  await waitFor(() => assert.match(container.textContent ?? '', /Alpha Repo/));
});

test('editing a new job sends the switched provider to PATCH /api/scheduled-jobs/:id', async () => {
  stubCatalogAndCapabilities();
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([NEW_JOB]));
  const updateSpy = vi.spyOn(api.scheduledJobs, 'update').mockImplementation(async () => okResponse({
    ...NEW_JOB,
    provider: 'codex',
    options: { model: 'plain', permissionMode: 'default' },
  }));

  const { container, getByRole, findAllByRole } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /Panel New Job/));
  fireEvent.click(getByRole('button', { name: /job\.edit|edit|编辑/i }));

  await waitFor(() => assert.match(container.textContent ?? '', /Reasoner/));
  const modelButton = getByRole('button', { name: 'form.model' });
  assert.ok(modelButton);
  assert.equal((modelButton.textContent ?? '').includes('Claude'), false);
  assert.ok(modelButton.querySelector('[title="Claude"]'));
  fireEvent.click(modelButton);

  const plainOptions = await findAllByRole('option', { name: /Plain/i });
  const codexPlain = plainOptions
    .find((node) => node.closest('[cmdk-group]')?.textContent?.includes('OpenAI'));
  assert.ok(codexPlain);
  fireEvent.click(codexPlain);

  const saveButton = getByRole('button', { name: /form\.save|save|保存/i });
  fireEvent.click(saveButton);

  await waitFor(() => assert.equal(updateSpy.mock.calls.length, 1));
  const [jobId, patch] = updateSpy.mock.calls[0];
  assert.equal(jobId, NEW_JOB.id);
  assert.equal(patch.provider, 'codex');
  assert.deepEqual(patch.options, { model: 'plain', permissionMode: 'default' });
});

test('editing a bound reuse job to rebind another engine session omits provider from PATCH payload', async () => {
  stubCatalogAndCapabilities();
  const sessions: ProjectSession[] = [
    { id: 'sess-claude', summary: 'Claude Thread', provider: 'claude' },
    { id: 'sess-codex', summary: 'Codex Thread', provider: 'codex' },
  ];
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([BOUND_JOB]));
  const updateSpy = vi.spyOn(api.scheduledJobs, 'update').mockImplementation(async () => okResponse({
    ...BOUND_JOB,
    provider: 'codex',
    sessionId: 'sess-codex',
  }));

  const { container, getByRole } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" sessions={sessions} />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /Panel Bound Job/));
  fireEvent.click(getByRole('button', { name: /job\.edit|edit|编辑/i }));

  const sessionSelect = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="sess-codex"]')) as HTMLSelectElement;
  assert.ok(sessionSelect);
  fireEvent.change(sessionSelect, { target: { value: 'sess-codex' } });

  const saveButton = getByRole('button', { name: /form\.save|save|保存/i });
  fireEvent.click(saveButton);

  await waitFor(() => assert.equal(updateSpy.mock.calls.length, 1));
  const [jobId, patch] = updateSpy.mock.calls[0];
  assert.equal(jobId, BOUND_JOB.id);
  assert.equal('provider' in patch, false);
  assert.equal(patch.sessionId, 'sess-codex');
});

test('run history expands inline inside the active job card and switches as an accordion', async () => {
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([NEW_JOB, BOUND_JOB]));
  const runsSpy = vi.spyOn(api.scheduledJobs, 'runs').mockImplementation(async (jobId: string) => {
    if (jobId === NEW_JOB.id) {
      return okResponse([
        {
          id: 'run-1',
          jobId: NEW_JOB.id,
          status: 'succeeded',
          trigger: 'manual',
          startedAt: '2026-12-22T15:34:53.000Z',
          finishedAt: '2026-12-22T15:38:05.000Z',
          sessionId: 'sess-run-1',
          error: null,
        },
      ]);
    }
    return okResponse([]);
  });
  const onOpenJobSession = vi.fn();

  const { container, getAllByRole, getByRole } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" onNavigateToJobSession={onOpenJobSession} />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /Panel Bound Job/));

  const getJobCards = () => Array.from(container.querySelectorAll('ul > li')).filter((node) => {
    const text = node.textContent ?? '';
    return text.includes('Panel New Job') || text.includes('Panel Bound Job');
  });

  // Expand the first job via its history button.
  fireEvent.click(getAllByRole('button', { name: /job\.history|history|运行历史/i })[0]);

  await waitFor(() => {
    const [firstCard, secondCard] = getJobCards();
    assert.ok(firstCard.querySelector('section'));
    assert.match(firstCard.textContent ?? '', /runs\.openSession|open session|打开会话/i);
    assert.equal(secondCard.querySelector('section'), null);
  });
  // No detached history section is rendered outside the job list.
  const list = container.querySelector('ul');
  assert.ok(list);
  assert.equal(list.nextElementSibling, null);

  // Clicking "Open session" forwards the owning job metadata.
  fireEvent.click(getByRole('button', { name: /runs\.openSession|open session|打开会话/i }));
  assert.equal(onOpenJobSession.mock.calls.length, 1);
  assert.equal(onOpenJobSession.mock.calls[0][0], 'sess-run-1');
  assert.equal(onOpenJobSession.mock.calls[0][1].id, NEW_JOB.id);

  // Clicking the second job's last-run status button switches the accordion to the second card.
  const secondCardStatusBtn = Array.from(getJobCards()[1].querySelectorAll('button'))
    .find((btn) => /job\.neverRan|never ran|尚未运行/i.test(btn.textContent ?? ''));
  assert.ok(secondCardStatusBtn);
  fireEvent.click(secondCardStatusBtn);

  await waitFor(() => {
    const [firstCard, secondCard] = getJobCards();
    assert.equal(firstCard.querySelector('section'), null);
    assert.ok(secondCard.querySelector('section'));
    assert.match(secondCard.textContent ?? '', /runs\.empty|no runs|还没有运行记录/i);
  });
  assert.equal(runsSpy.mock.calls.length, 2);

  // Clicking close collapses the inline history section.
  fireEvent.click(getByRole('button', { name: /runs\.close|close|关闭/i }));
  await waitFor(() => {
    const [firstCard, secondCard] = getJobCards();
    assert.equal(firstCard.querySelector('section'), null);
    assert.equal(secondCard.querySelector('section'), null);
  });
});

const PENDING_MESSAGE_A = {
  id: 'msg-a',
  sessionId: 'sess-a',
  content: 'message in workspace a',
  options: {},
  scheduledFor: '2026-12-28T09:00:00.000Z',
  status: 'pending' as const,
  failureReason: null,
  projectPath: '/workspace/a',
  provider: 'claude',
  sessionTitle: 'Thread A',
  createdAt: '2026-12-27T00:00:00.000Z',
};

const PENDING_MESSAGE_B = {
  ...PENDING_MESSAGE_A,
  id: 'msg-b',
  sessionId: 'sess-b',
  content: 'message in workspace b',
  projectPath: '/workspace/b',
  sessionTitle: 'Thread B',
};

test('single-project view lists only this workspace\'s waiting delayed messages, with their session', async () => {
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([NEW_JOB]));
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(
    async () => okResponse([PENDING_MESSAGE_A, PENDING_MESSAGE_B]),
  );

  const { container } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /message in workspace a/));
  assert.match(container.textContent ?? '', /Thread A/);
  // The other workspace's waiting message stays out of this project's tab.
  assert.equal((container.textContent ?? '').includes('message in workspace b'), false);
  // The recurring job still renders below the delayed-messages section.
  assert.match(container.textContent ?? '', /Panel New Job/);
});

test('allProjects view lists every delayed message and cancelling one calls the cancel endpoint', async () => {
  const cancelSpy = vi.spyOn(api.scheduledMessages, 'cancel').mockImplementation(
    async () => okResponse({ cancelled: true }),
  );
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([]));
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(
    async () => okResponse([PENDING_MESSAGE_A, PENDING_MESSAGE_B]),
  );

  const { container, getAllByRole } = render(
    <ScheduledJobsPanel
      allProjects
      embedded
      allowCreate={false}
      projects={[{ projectId: 'proj-a', name: 'a', displayName: 'Workspace A', fullPath: '/workspace/a', path: '/workspace/a' }]}
    />,
  );

  await waitFor(() => assert.match(container.textContent ?? '', /message in workspace a/));
  assert.match(container.textContent ?? '', /message in workspace b/);

  fireEvent.click(getAllByRole('button', { name: /messages\.cancel|取消定时消息|Cancel scheduled message/i })[0]);
  await waitFor(() => assert.equal(cancelSpy.mock.calls.length, 1));
  assert.equal(cancelSpy.mock.calls[0][0], 'msg-a');
});

test('clicking a delayed message row navigates to its conversation', async () => {
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([]));
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(async () => okResponse([PENDING_MESSAGE_A]));
  const onNavigateToMessageSession = vi.fn();

  const { getByRole } = render(
    <ScheduledJobsPanel projectPath="/workspace/a" onNavigateToMessageSession={onNavigateToMessageSession} />,
  );

  await waitFor(() => getByRole('button', { name: /messages\.openSession|打开会话|Open conversation/i }));
  fireEvent.click(getByRole('button', { name: /messages\.openSession|打开会话|Open conversation/i }));

  await waitFor(() => assert.equal(onNavigateToMessageSession.mock.calls.length, 1));
  assert.equal(onNavigateToMessageSession.mock.calls[0][0].id, 'msg-a');
});

test('untitled conversations show distinct short session IDs', async () => {
  vi.spyOn(api.scheduledJobs, 'list').mockResolvedValue(okResponse([]));
  vi.spyOn(api.scheduledMessages, 'list').mockResolvedValue(okResponse([
    { ...PENDING_MESSAGE_A, sessionId: 'abcdefgh-1234', sessionTitle: null },
    { ...PENDING_MESSAGE_B, sessionId: 'xyz', sessionTitle: '  ' },
  ]));
  const { container } = render(<ScheduledJobsPanel projectPath="/workspace/a" allProjects />);
  await waitFor(() => assert.match(container.textContent ?? '', /abcdefgh…/));
  assert.match(container.textContent ?? '', /xyz/);
});

test('an upgraded Cursor job keeps its configuration and history without offering resume, edit or run', async () => {
  const retired: ScheduledJob = { ...NEW_JOB, provider: 'cursor', enabled: true };
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(async () => okResponse([retired]));
  const { getByRole, queryByRole } = render(<ScheduledJobsPanel projectPath="/workspace/a" />);
  await waitFor(() => assert.match(getByRole('listitem').textContent ?? '', /Panel New Job/));
  assert.match(getByRole('listitem').textContent ?? '', /cursor.*reasoner/i);
  assert.equal((getByRole('button', { name: /job.runNow|run now/i }) as HTMLButtonElement).disabled, true);
  assert.equal((getByRole('button', { name: /job.edit|^edit$/i }) as HTMLButtonElement).disabled, true);
  assert.equal(queryByRole('button', { name: /job.pause|job.resume/i }), null);
  assert.ok(getByRole('button', { name: /job.history|^history$/i }));
});
