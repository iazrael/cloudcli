import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import { api } from '@/shared/api';
import type { ProjectSession, ScheduledJob } from '@/shared/types';
import { toLocalDateTimeInputValue } from '@/shared/utils';
import { ScheduledJobForm } from '@/modules/scheduled-jobs/ScheduledJobForm';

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
  onSave: (input: Record<string, unknown>) => void,
  sessions: ProjectSession[] = [],
) {
  vi.spyOn(api.providers, 'models').mockImplementation(async () => okResponse({
    models: { OPTIONS: [
      { value: 'reasoner', label: 'Reasoner', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
      { value: 'plain', label: 'Plain' },
    ] },
  }));
  vi.spyOn(api.providers, 'capabilities').mockImplementation(async () => okResponse({ providers: [] }));
  return render(
    <ScheduledJobForm
      projectPath="/workspace/a"
      sessions={sessions}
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

  const boundSaved = onSave.mock.calls[1][0] as Record<string, unknown>;
  assert.equal(boundSaved.sessionMode, 'reuse');
  assert.equal(boundSaved.sessionId, 'sess-existing');
});
