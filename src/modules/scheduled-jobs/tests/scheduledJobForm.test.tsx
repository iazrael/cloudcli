import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import { api } from '@/shared/api';
import type { ProjectSession, ScheduledJob, ScheduledJobFormInput } from '@/shared/types';
import { toLocalDateTimeInputValue } from '@/shared/utils';
import { ScheduledJobForm } from '@/modules/scheduled-jobs/ScheduledJobForm';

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

function okResponse(data: unknown): Response {
  return { ok: true, json: async () => ({ success: true, data }) } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Locates the schedule select by the one-off option only it carries. */
function scheduleSelect(container: HTMLElement): HTMLSelectElement {
  const select = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="once"]'));
  assert.ok(select, 'the schedule select offers a one-off choice');
  return select as HTMLSelectElement;
}

function renderForm(
  editingJob: ScheduledJob | null,
  onSave: (input: ScheduledJobFormInput) => void,
  sessions: ProjectSession[] = [],
  extraProps: { projectId?: string; hasMoreSessions?: boolean } = {},
) {
  vi.spyOn(api.providers, 'models').mockImplementation(async () => okResponse({
    models: { OPTIONS: [
      { value: 'reasoner', label: 'Reasoner', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
      { value: 'plain', label: 'Plain' },
    ] },
  }));
  vi.spyOn(api.providers, 'authStatus').mockImplementation(async () => okResponse({ installed: true }));
  vi.spyOn(api.providers, 'capabilities').mockImplementation(async () => okResponse({
    providers: [
      { provider: 'claude', permissionModes: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] },
      { provider: 'codex', permissionModes: ['default', 'acceptEdits', 'bypassPermissions'] },
      { provider: 'opencode', permissionModes: ['default', 'bypassPermissions'] },
    ],
  }));
  return render(
    <ScheduledJobForm
      projectId={extraProps.projectId}
      projectPath="/workspace/a"
      sessions={sessions}
      hasMoreSessions={extraProps.hasMoreSessions}
      editingJob={editingJob}
      saving={false}
      error={null}
      onSave={onSave}
      onCancel={() => {}}
    />,
  );
}

test('a one-off is saved as runAt, not as a cron expression', () => {
  const onSave = vi.fn();
  const { container } = renderForm(null, onSave);

  fireEvent.change(container.querySelector('input[type="text"]') as HTMLInputElement, {
    target: { value: 'One-off' },
  });
  fireEvent.change(container.querySelector('textarea') as HTMLTextAreaElement, {
    target: { value: 'check once' },
  });
  fireEvent.change(scheduleSelect(container), { target: { value: 'once' } });

  const onceInput = container.querySelector('input[type="datetime-local"]') as HTMLInputElement;
  assert.ok(onceInput, 'picking the one-off schedule reveals the instant picker');
  fireEvent.change(onceInput, { target: { value: '2027-03-05T09:30' } });

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  assert.equal(onSave.mock.calls.length, 1);
  const saved = onSave.mock.calls[0][0] as { runAt?: string; cronExpression?: string };
  assert.equal(saved.runAt, new Date('2027-03-05T09:30').toISOString());
  assert.equal(saved.cronExpression, undefined);
});

test('editing a one-off opens on its instant and keeps saving it as runAt', async () => {
  const runAt = new Date(2027, 2, 5, 9, 30);
  const job: ScheduledJob = {
    id: 'job-once',
    name: 'One-off',
    provider: 'opencode',
    projectPath: '/workspace/a',
    sessionId: null,
    sessionMode: 'new',
    rotateAfterDays: null,
    prompt: 'check once',
    options: { model: 'reasoner', effort: 'high', extra: true },
    cronExpression: '30 9 5 3 *',
    timezone: 'Europe/Budapest',
    runAt: runAt.toISOString(),
    enabled: true,
    nextRunAt: runAt.toISOString(),
    lastRunAt: null,
    lastStatus: null,
    createdAt: '2026-09-23T00:00:00.000Z',
  };
  const onSave = vi.fn();
  const { container } = renderForm(job, onSave);

  await waitFor(() => assert.match(container.textContent ?? '', /Reasoner/));
  const choices = container.querySelectorAll('button[aria-pressed]');
  assert.equal(choices[2]?.getAttribute('aria-pressed'), 'true');
  fireEvent.click(choices[1]!);
  assert.equal(scheduleSelect(container).value, 'once');
  const onceInput = container.querySelector('input[type="datetime-local"]') as HTMLInputElement;
  assert.equal(onceInput.value, toLocalDateTimeInputValue(runAt));

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  const saved = onSave.mock.calls[0][0] as { runAt?: string };
  assert.equal(saved.runAt, runAt.toISOString());
  assert.deepEqual(onSave.mock.calls[0][0].options, { ...job.options, effort: 'low', permissionMode: 'bypassPermissions' });

  fireEvent.click(choices[0]!);
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);
  assert.deepEqual(onSave.mock.calls[1][0].options, { model: 'reasoner', extra: true, permissionMode: 'bypassPermissions' });
});

test('a reuse job offers session rotation and saves the chosen period', () => {
  const job: ScheduledJob = {
    id: 'job-reuse',
    name: 'Patrol',
    provider: 'opencode',
    projectPath: '/workspace/a',
    sessionId: 'session-a',
    sessionMode: 'reuse',
    rotateAfterDays: null,
    prompt: 'patrol',
    options: {},
    cronExpression: '28 0,8,16 * * *',
    timezone: 'UTC',
    runAt: null,
    enabled: true,
    nextRunAt: '2026-10-10T00:28:00.000Z',
    lastRunAt: null,
    lastStatus: null,
    createdAt: '2026-09-29T00:00:00.000Z',
  };
  const onSave = vi.fn();
  const { container } = renderForm(job, onSave);

  const rotateSelect = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="7"]')) as HTMLSelectElement;
  assert.ok(rotateSelect, 'a reuse job shows the rotation select');
  assert.equal(rotateSelect.value, '0');
  fireEvent.change(rotateSelect, { target: { value: '7' } });

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  const saved = onSave.mock.calls[0][0] as { rotateAfterDays?: number | null };
  assert.equal(saved.rotateAfterDays, 7);
});

test('a new-session job has no rotation and never sends it', () => {
  const onSave = vi.fn();
  const { container } = renderForm(null, onSave);

  assert.equal(container.querySelector('option[value="7"]'), null);

  fireEvent.change(container.querySelector('input[type="text"]') as HTMLInputElement, {
    target: { value: 'Daily' },
  });
  fireEvent.change(container.querySelector('textarea') as HTMLTextAreaElement, {
    target: { value: 'check' },
  });
  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  const saved = onSave.mock.calls[0][0] as Record<string, unknown>;
  assert.deepEqual(saved.options, { permissionMode: 'bypassPermissions' });
  assert.equal(saved.sessionMode, 'new');
  assert.equal('rotateAfterDays' in saved, false);
});

test('switching a new job to reuse supports auto-create and binding an existing session', () => {
  const sessions: ProjectSession[] = [
    { id: 'sess-existing', summary: 'Weekly Audit Thread', provider: 'claude' },
  ];
  const onSave = vi.fn();
  const { container } = renderForm(null, onSave, sessions);

  fireEvent.change(container.querySelector('input[type="text"]') as HTMLInputElement, {
    target: { value: 'Doc Sync' },
  });
  fireEvent.change(container.querySelector('textarea') as HTMLTextAreaElement, {
    target: { value: 'check docs' },
  });

  // Switch conversation mode to reuse (defaults to auto-create on first run).
  const modeButtons = container.querySelectorAll('[role="group"] button[aria-pressed]');
  fireEvent.click(modeButtons[1] as HTMLButtonElement);

  const sessionSelect = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="sess-existing"]')) as HTMLSelectElement;
  assert.ok(sessionSelect, 'reuse mode shows the target session selector');
  assert.equal(sessionSelect.value, '');

  const rotateSelect = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="7"]')) as HTMLSelectElement;
  fireEvent.change(rotateSelect, { target: { value: '7' } });

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  const autoSaved = onSave.mock.calls[0][0] as Record<string, unknown>;
  assert.equal(autoSaved.sessionMode, 'reuse');
  assert.equal(autoSaved.sessionId, null);
  assert.equal(autoSaved.rotateAfterDays, 7);

  // Now pick an existing session and save again.
  fireEvent.change(sessionSelect, { target: { value: 'sess-existing' } });
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  const boundSaved = onSave.mock.calls[1][0] as ScheduledJobFormInput;
  assert.equal(boundSaved.sessionMode, 'reuse');
  assert.equal(boundSaved.sessionId, 'sess-existing');
});

test('P1-1 & P2-3: rebinding an edited Claude job to a Codex session clears stale model/effort and falls back unsupported permissionMode', async () => {
  const editingJob: ScheduledJob = {
    id: 'job-rebind',
    name: 'Claude Review',
    provider: 'claude',
    projectPath: '/workspace/a',
    sessionId: null,
    sessionMode: 'new',
    rotateAfterDays: null,
    prompt: 'review code',
    options: { model: 'claude-sonnet-4', effort: 'high', permissionMode: 'auto', keepFlag: true },
    cronExpression: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    runAt: null,
    enabled: true,
    nextRunAt: '2027-03-05T01:00:00.000Z',
    lastRunAt: null,
    lastStatus: null,
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  const sessions: ProjectSession[] = [
    { id: 'sess-codex', summary: 'Codex Refactor Thread', provider: 'codex' },
  ];
  const onSave = vi.fn();
  const { container } = renderForm(editingJob, onSave, sessions);

  // Switch to reuse and select the Codex session.
  const modeButtons = container.querySelectorAll('[role="group"] button[aria-pressed]');
  fireEvent.click(modeButtons[1] as HTMLButtonElement);

  const sessionSelect = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="sess-codex"]')) as HTMLSelectElement;
  fireEvent.change(sessionSelect, { target: { value: 'sess-codex' } });

  // Wait for capabilities to settle: Codex does not support `auto`, so the picker and saved value fall back to `default`.
  const permissionTrigger = container.querySelector('button[aria-label="form.permissionMode"]') as HTMLButtonElement;
  await waitFor(() => assert.match(permissionTrigger.textContent ?? '', /default/i));

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  assert.equal(onSave.mock.calls.length, 1);
  const saved = onSave.mock.calls[0][0] as ScheduledJobFormInput;
  assert.equal(saved.provider, 'codex');
  assert.equal(saved.sessionId, 'sess-codex');
  assert.equal('model' in saved.options, false);
  assert.equal('effort' in saved.options, false);
  assert.equal(saved.options.permissionMode, 'default');
  assert.equal(saved.options.keepFlag, true);
});

test('P2-2: target session picker paginates across three pages using sessionMeta.hasMore and filters sessions', async () => {
  const initialSessions: ProjectSession[] = Array.from({ length: 20 }, (_, index) => ({
    id: `sess-${index + 1}`,
    summary: `Session #${index + 1}`,
    provider: 'claude',
  }));
  const page2: ProjectSession[] = Array.from({ length: 20 }, (_, index) => ({
    id: `sess-${index + 21}`,
    summary: `Session #${index + 21}`,
    provider: 'claude',
  }));
  const page3: ProjectSession[] = [
    { id: 'sess-41', summary: 'Nightly Release Checklist', provider: 'codex' },
    { id: 'sess-42', summary: 'Session #42', provider: 'claude' },
  ];
  const projectSessionsSpy = vi.spyOn(api, 'projectSessions')
    .mockResolvedValueOnce(
      new Response(JSON.stringify({
        projectId: 'proj-1',
        sessions: page2,
        sessionMeta: { hasMore: true, total: 42 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({
        projectId: 'proj-1',
        sessions: page3,
        sessionMeta: { hasMore: false, total: 42 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

  const onSave = vi.fn();
  const { container } = renderForm(null, onSave, initialSessions, {
    projectId: 'proj-1',
    hasMoreSessions: true,
  });

  fireEvent.change(container.querySelector('input[type="text"]') as HTMLInputElement, {
    target: { value: 'Paginated Job' },
  });
  fireEvent.change(container.querySelector('textarea') as HTMLTextAreaElement, {
    target: { value: 'check release' },
  });

  // Switch to reuse mode.
  const modeButtons = container.querySelectorAll('[role="group"] button[aria-pressed]');
  fireEvent.click(modeButtons[1] as HTMLButtonElement);

  const findLoadMoreBtn = () => Array.from(container.querySelectorAll('button'))
    .find((btn) => /loadMoreSessions|load more|加载更多/i.test(btn.textContent ?? '')) as HTMLButtonElement | undefined;

  // Load page 2 (items 21..40); sessionMeta.hasMore is true so Load more stays visible.
  const firstLoadMoreBtn = findLoadMoreBtn();
  assert.ok(firstLoadMoreBtn, 'expected Load more sessions button when hasMoreSessions is true');
  fireEvent.click(firstLoadMoreBtn);

  await waitFor(() => assert.equal(projectSessionsSpy.mock.calls.length, 1));
  assert.deepEqual(projectSessionsSpy.mock.calls[0], ['proj-1', { limit: 20, offset: 20 }]);

  // Load page 3 (items 41..42); sessionMeta.hasMore is false so Load more disappears afterward.
  await waitFor(() => assert.ok(findLoadMoreBtn(), 'Load more button must stay visible when page 2 reports sessionMeta.hasMore=true'));
  fireEvent.click(findLoadMoreBtn()!);

  await waitFor(() => assert.equal(projectSessionsSpy.mock.calls.length, 2));
  assert.deepEqual(projectSessionsSpy.mock.calls[1], ['proj-1', { limit: 20, offset: 40 }]);
  await waitFor(() => assert.equal(findLoadMoreBtn(), undefined));

  // Filter for the newly loaded 41st session and bind it.
  const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
  assert.ok(searchInput);
  fireEvent.change(searchInput, { target: { value: 'Release Checklist' } });

  const sessionSelect = Array.from(container.querySelectorAll('select'))
    .find((candidate) => candidate.querySelector('option[value="sess-41"]')) as HTMLSelectElement;
  assert.ok(sessionSelect, 'session #41 should appear after loading the third page');
  fireEvent.change(sessionSelect, { target: { value: 'sess-41' } });

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  const saved = onSave.mock.calls[0][0] as ScheduledJobFormInput;
  assert.equal(saved.sessionMode, 'reuse');
  assert.equal(saved.sessionId, 'sess-41');
  assert.equal(saved.provider, 'codex');
});

test('editing a new-mode job lets the user switch providers across engines and falls back unsupported permissionMode', async () => {
  const editingJob: ScheduledJob = {
    id: 'job-edit-provider',
    name: 'Claude Patrol',
    provider: 'claude',
    projectPath: '/workspace/a',
    sessionId: null,
    sessionMode: 'new',
    rotateAfterDays: null,
    prompt: 'check workspace',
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
  const onSave = vi.fn();
  const { container, findAllByRole } = renderForm(editingJob, onSave);

  await waitFor(() => assert.match(container.textContent ?? '', /Reasoner/));

  // Open the unified model picker and confirm other engines (e.g. OpenAI / Codex) are selectable.
  const modelButton = Array.from(container.querySelectorAll('button'))
    .find((btn) => (btn.textContent ?? '').includes('Claude') && (btn.textContent ?? '').includes('Reasoner'));
  assert.ok(modelButton, 'expected model picker trigger button');
  assert.equal(modelButton.disabled, false);
  fireEvent.click(modelButton);

  const plainOptions = await findAllByRole('option', { name: /Plain/i });
  // Choose the Codex "Plain" model (no effort options -> clears stale effort).
  const codexPlain = plainOptions.find((node) => node.closest('[cmdk-group]')?.textContent?.includes('OpenAI'));
  assert.ok(codexPlain, 'expected Codex Plain option inside the picker');
  fireEvent.click(codexPlain);

  // Codex does not support `auto`, so permissionMode falls back to `default`.
  const permissionTrigger = container.querySelector('button[aria-label="form.permissionMode"]') as HTMLButtonElement;
  await waitFor(() => assert.match(permissionTrigger.textContent ?? '', /default/i));

  const buttons = Array.from(container.querySelectorAll('button'));
  fireEvent.click(buttons[buttons.length - 1] as HTMLButtonElement);

  assert.equal(onSave.mock.calls.length, 1);
  const saved = onSave.mock.calls[0][0] as ScheduledJobFormInput;
  assert.equal(saved.provider, 'codex');
  assert.equal(saved.options.model, 'plain');
  assert.equal('effort' in saved.options, false);
  assert.equal(saved.options.permissionMode, 'default');
});

test('editing a bound reuse job keeps the model/provider button disabled while an unbound reuse job allows switching', async () => {
  const boundJob: ScheduledJob = {
    id: 'job-bound-locked',
    name: 'Bound Patrol',
    provider: 'claude',
    projectPath: '/workspace/a',
    sessionId: 'sess-bound',
    sessionMode: 'reuse',
    rotateAfterDays: null,
    prompt: 'check',
    options: {},
    cronExpression: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    runAt: null,
    enabled: true,
    nextRunAt: '2027-03-05T01:00:00.000Z',
    lastRunAt: null,
    lastStatus: null,
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  const unboundJob: ScheduledJob = {
    ...boundJob,
    id: 'job-unbound-unlocked',
    sessionId: null,
  };

  const boundRender = renderForm(boundJob, vi.fn(), [
    { id: 'sess-bound', summary: 'Bound Thread', provider: 'claude' },
  ]);
  const boundTrigger = Array.from(boundRender.container.querySelectorAll('button'))
    .find((btn) => (btn.textContent ?? '').includes('Claude'));
  assert.ok(boundTrigger);
  assert.equal(boundTrigger.disabled, true);
  boundRender.unmount();

  const unboundRender = renderForm(unboundJob, vi.fn());
  const unboundTrigger = Array.from(unboundRender.container.querySelectorAll('button'))
    .find((btn) => (btn.textContent ?? '').includes('Claude'));
  assert.ok(unboundTrigger);
  assert.equal(unboundTrigger.disabled, false);
  fireEvent.click(unboundTrigger);
  const plainOptions = await unboundRender.findAllByRole('option', { name: /Plain/i });
  assert.ok(plainOptions.some((node) => node.closest('[cmdk-group]')?.textContent?.includes('OpenAI')));
});

test('the prompt field offers the fullscreen editor once its content exceeds two lines', () => {
  const onSave = vi.fn();
  const { container } = renderForm(null, onSave);

  const prompt = container.querySelector('textarea') as HTMLTextAreaElement;
  // jsdom measures textareas at zero height; pin three lines to cross the expand threshold.
  Object.defineProperty(prompt, 'scrollHeight', { get: () => 72, configurable: true });
  Object.defineProperty(prompt, 'clientHeight', { get: () => 24, configurable: true });

  const expandTrigger = () => Array.from(container.querySelectorAll('button'))
    .find((btn) => /input\.expandEditor|Fullscreen editor|全屏编辑/.test(btn.getAttribute('aria-label') ?? ''));

  assert.equal(expandTrigger(), undefined, 'short prompts keep the field compact');
  fireEvent.change(prompt, { target: { value: 'line1\nline2\nline3' } });
  assert.ok(expandTrigger(), 'the expand trigger appears above two lines');

  fireEvent.click(expandTrigger() as HTMLButtonElement);
  const shell = document.querySelector('[data-fullscreen-shell="true"]');
  assert.ok(shell, 'entering fullscreen mounts the full-viewport editor layer');
  assert.equal(shell!.parentElement, document.body, 'fullscreen layer portals to document.body');
  assert.ok(shell!.textContent?.includes('form.prompt'), 'fullscreen header shows the field label');

  const exit = Array.from(shell!.querySelectorAll('button'))
    .find((btn) => /input\.collapseEditor|Exit fullscreen|退出全屏/.test(btn.getAttribute('aria-label') ?? ''));
  assert.ok(exit, 'the fullscreen layer carries the exit button');
  fireEvent.click(exit as HTMLButtonElement);
  assert.equal(document.querySelector('[data-fullscreen-shell="true"]'), null);

  // Clicking the prompt label text must not accidentally trigger the expand button.
  const promptLabel = Array.from(container.querySelectorAll('label'))
    .find((label) => label.textContent?.includes('form.prompt'));
  assert.ok(promptLabel, 'prompt label is rendered');
  fireEvent.click(promptLabel as HTMLLabelElement);
  assert.equal(document.querySelector('[data-fullscreen-shell="true"]'), null);
});

test('model picker hides providers reported as not installed', async () => {
  vi.spyOn(api.providers, 'models').mockImplementation(async () => okResponse({
    models: { OPTIONS: [{ value: 'plain', label: 'Plain' }] },
  }));
  vi.spyOn(api.providers, 'capabilities').mockImplementation(async () => okResponse({
    providers: [
      { provider: 'claude', permissionModes: ['default'] },
      { provider: 'cursor', permissionModes: ['default'] },
      { provider: 'opencode', permissionModes: ['default'] },
    ],
  }));
  vi.spyOn(api.providers, 'authStatus').mockImplementation(async (provider) => okResponse({
    installed: provider !== 'cursor' && provider !== 'opencode',
  }));

  const { container, findAllByRole } = render(
    <ScheduledJobForm
      projectPath="/workspace/a"
      editingJob={null}
      saving={false}
      error={null}
      onSave={() => {}}
      onCancel={() => {}}
    />,
  );

  const modelButton = Array.from(container.querySelectorAll('button'))
    .find((btn) => (btn.textContent ?? '').includes('Claude'));
  assert.ok(modelButton);
  fireEvent.click(modelButton);

  const plainOptions = await findAllByRole('option', { name: /Plain/i });
  await waitFor(() => {
    const groupTexts = Array.from(document.body.querySelectorAll('[cmdk-group]'))
      .map((node) => node.textContent ?? '');
    assert.ok(groupTexts.some((text) => text.includes('Anthropic')));
    assert.equal(groupTexts.some((text) => text.includes('Cursor')), false);
    assert.equal(groupTexts.some((text) => text.includes('OpenCode')), false);
  });
  assert.ok(plainOptions.length > 0);
});
