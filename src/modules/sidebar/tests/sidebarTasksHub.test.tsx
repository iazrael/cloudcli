import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { WorkspaceTaskSourcesProvider } from '@/shared/context/WorkspaceTaskSourcesContext';
import { SidebarTasksHubDialog } from '@/modules/sidebar/SidebarTasksHub';
import { useSidebarTasksHub } from '@/modules/sidebar/hooks/useSidebarTasksHub';
import { api } from '@/shared/api';
import { OPEN_TASKS_HUB_EVENT } from '@/shared/constants';
import type { Project, ScheduledJob } from '@/shared/types';

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: WorkspaceTaskSourcesProvider });


vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<object>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));

const PROJECTS: Project[] = [
  {
    projectId: 'p1',
    displayName: 'CloudCLI',
    fullPath: '/workspaces/cloudcli',
    path: '/workspaces/cloudcli',
    sessions: [],
  },
  {
    projectId: 'p2',
    displayName: 'Faye',
    fullPath: '/workspaces/Faye',
    path: '/workspaces/Faye',
    sessions: [],
  },
];

const JOBS: ScheduledJob[] = [
  {
    id: 'job-1',
    name: 'Weekly docs audit',
    provider: 'antigravity',
    projectPath: '/workspaces/cloudcli',
    sessionId: null,
    sessionMode: 'new',
    rotateAfterDays: null,
    prompt: 'Check docs sync',
    options: {},
    cronExpression: '0 18 * * 5',
    timezone: 'Asia/Shanghai',
    runAt: null,
    enabled: true,
    nextRunAt: '2026-12-25T10:00:00.000Z',
    lastRunAt: null,
    lastStatus: null,
    createdAt: '2026-12-20T00:00:00.000Z',
  },
  {
    id: 'job-2',
    name: 'Morning patrol',
    provider: 'claude',
    projectPath: '/workspaces/Faye',
    sessionId: 'sess-faye-1',
    sessionMode: 'reuse',
    rotateAfterDays: null,
    prompt: 'Inspect patrol report',
    options: {},
    cronExpression: '0 5 * * *',
    timezone: 'Asia/Shanghai',
    runAt: null,
    enabled: true,
    nextRunAt: '2026-12-24T21:00:00.000Z',
    lastRunAt: null,
    lastStatus: null,
    createdAt: '2026-12-20T00:00:00.000Z',
  },
];

function TasksHubHarness({
  onNavigateToSession = vi.fn(),
}: {
  onNavigateToSession?: (sessionId: string, projectPath?: string, provider?: string) => void;
}) {
  const hub = useSidebarTasksHub();
  return (
    <>
      {hub.showTasksHub && (
        <button type="button" onClick={hub.openTasksHub} title="open-tasks-hub">
          open-tasks-hub
          {hub.pendingApprovalsCount > 0 && (
            <span data-testid="approval-badge">{hub.pendingApprovalsCount}</span>
          )}
          {hub.pendingScheduledMessagesCount > 0 && (
            <span data-testid="delayed-badge">{hub.pendingScheduledMessagesCount}</span>
          )}
        </button>
      )}
      <SidebarTasksHubDialog
        open={hub.open}
        activeTab={hub.activeTab}
        onTabChange={hub.setActiveTab}
        onClose={hub.closeTasksHub}
        projects={PROJECTS}
        scheduledEnabled={hub.scheduledEnabled}
        executionEnabled={hub.executionEnabled}
        executionFeed={hub.executionFeed}
        pendingApprovalsCount={hub.pendingApprovalsCount}
        pendingScheduledMessagesCount={hub.pendingScheduledMessagesCount}
        onNavigateToSession={onNavigateToSession}
      />
    </>
  );
}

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

beforeEach(() => {
  vi.spyOn(api.scheduledJobs, 'settings').mockImplementation(
    async () => Response.json({ success: true, data: { settings: { enabled: true } } }),
  );
  vi.spyOn(api.scheduledJobs, 'list').mockImplementation(
    async () => Response.json({ success: true, data: JOBS }),
  );
  vi.spyOn(api.scheduledJobs, 'runs').mockImplementation(
    async () => Response.json({
      success: true,
      data: [
        {
          id: 'run-1',
          jobId: 'job-2',
          status: 'succeeded',
          trigger: 'scheduled',
          startedAt: '2026-12-23T00:00:00.000Z',
          finishedAt: '2026-12-23T00:01:00.000Z',
          sessionId: 'sess-faye-1',
          error: null,
        },
      ],
    }),
  );
  vi.spyOn(api.executions, 'settings').mockImplementation(
    async () => Response.json({ enabled: true }),
  );
  vi.spyOn(api.executions, 'list').mockImplementation(
    async () => Response.json({ tasks: [] }),
  );
  vi.spyOn(api.executions, 'callbacks').mockImplementation(
    async () => Response.json({ callbacks: [] }),
  );
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(
    async () => Response.json({ success: true, data: [] }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('defaults to the Scheduled tasks tab in management-only mode, filters by project, and navigates to a run session', async () => {
  const onNavigateToSession = vi.fn();
  render(<TasksHubHarness onNavigateToSession={onNavigateToSession} />);

  fireEvent.click(await screen.findByTitle('open-tasks-hub'));

  const scheduledTab = screen.getByRole('tab', { name: 'sidebar:tasksHub.scheduledTab' });
  expect(scheduledTab.getAttribute('aria-selected')).toBe('true');

  // Both projects' scheduled jobs appear with workspace labels, and no "+ New task" button is rendered.
  expect(await screen.findByText('Weekly docs audit')).toBeTruthy();
  expect(screen.getByText('Morning patrol')).toBeTruthy();
  expect(screen.queryByText('panel.newJob')).toBeNull();

  // Filter down to Faye only.
  fireEvent.change(screen.getByLabelText('panel.allProjects'), {
    target: { value: '/workspaces/Faye' },
  });
  expect(screen.queryByText('Weekly docs audit')).toBeNull();
  expect(screen.getByText('Morning patrol')).toBeTruthy();

  // Open run history and jump to the run's session; dialog closes after navigation.
  fireEvent.click(screen.getByRole('button', { name: 'job.history' }));
  fireEvent.click(await screen.findByRole('button', { name: 'runs.openSession' }));
  expect(onNavigateToSession).toHaveBeenCalledWith('sess-faye-1', '/workspaces/Faye', 'claude');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('auto-selects the Orchestration tab when pending approvals exist and responds to OPEN_TASKS_HUB_EVENT', async () => {
  vi.spyOn(api.executions, 'list').mockImplementation(
    async () => Response.json({
      tasks: [
        {
          taskId: 'task-approval',
          projectPath: '/workspaces/cloudcli',
          state: 'succeeded',
          provider: 'codex',
          promptPreview: 'merge worker branch',
          approval: { id: 'req-1', action: 'merge', details: 'review diff' },
        },
      ],
    }),
  );

  render(<TasksHubHarness />);
  expect((await screen.findByTestId('approval-badge')).textContent).toBe('1');

  // Opening via command-palette event routes directly to Orchestration because an approval is waiting.
  fireEvent(window, new Event(OPEN_TASKS_HUB_EVENT));

  const executionsTab = await screen.findByRole('tab', { name: /sidebar:tasksHub\.executionsTab/ });
  expect(executionsTab.getAttribute('aria-selected')).toBe('true');
  expect(await screen.findByText('merge worker branch')).toBeTruthy();
});

it('keeps the Tasks Hub entry available for retry when both features are disabled and execution fetch fails', async () => {
  vi.spyOn(api.scheduledJobs, 'settings').mockImplementation(
    async () => Response.json({ success: true, data: { settings: { enabled: false } } }),
  );
  vi.spyOn(api.executions, 'settings').mockImplementation(
    async () => Response.json({ enabled: false }),
  );
  vi.spyOn(api.executions, 'list').mockImplementation(async () => new Response(null, { status: 503 }));

  render(<TasksHubHarness />);
  expect(await screen.findByTitle('open-tasks-hub')).toBeTruthy();
});

it('allows opening, navigating, dismissing, and selecting a model in UnifiedModelPicker from the Tasks Hub', async () => {
  vi.spyOn(api.providers, 'models').mockImplementation(async () => Response.json({
    success: true,
    data: {
      models: {
        OPTIONS: [
          { value: 'gemini-neon', label: 'Gemini Neon' },
          { value: 'gemini-pro', label: 'Gemini Pro' },
        ],
      },
    },
  }));
  vi.spyOn(api.providers, 'capabilities').mockImplementation(async () => Response.json({
    success: true,
    data: {
      providers: [
        { provider: 'antigravity', permissionModes: ['default', 'bypassPermissions'] },
      ],
    },
  }));

  render(<TasksHubHarness />);
  fireEvent.click(await screen.findByTitle('open-tasks-hub'));
  expect(await screen.findByText('Weekly docs audit')).toBeTruthy();

  // Rendered as a portal dialog rather than native <dialog>.showModal() so nested portal pickers are not occluded.
  expect(document.querySelector('dialog')).toBeNull();
  const hubDialog = screen.getByRole('dialog', { name: 'sidebar:tasksHub.title' });

  const editButtons = screen.getAllByRole('button', { name: 'job.edit' });
  fireEvent.click(editButtons[0]!);

  const modelTrigger = await screen.findByRole('button', { name: /Antigravity/ });
  fireEvent.click(modelTrigger);

  // UnifiedModelPicker portal mounts after the hub dialog in document order.
  const dialogs = await screen.findAllByRole('dialog');
  expect(dialogs.length).toBe(2);
  const pickerDialog = dialogs.find((node) => node !== hubDialog)!;
  expect(Boolean(hubDialog.compareDocumentPosition(pickerDialog) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

  // Pressing Escape closes only the model picker, leaving the Tasks Hub open.
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.getAllByRole('dialog').length).toBe(1));
  expect(screen.getByRole('dialog', { name: 'sidebar:tasksHub.title' })).toBeTruthy();

  // Reopen picker and select a model.
  fireEvent.click(modelTrigger);
  const option = await screen.findByText('Gemini Neon');
  fireEvent.click(option);
  await waitFor(() => expect(modelTrigger.textContent).toContain('Gemini Neon'));
});

it('moves focus to the dialog container on open instead of the close button', async () => {
  render(<TasksHubHarness />);
  fireEvent.click(await screen.findByTitle('open-tasks-hub'));

  const hubDialog = await screen.findByRole('dialog', { name: 'sidebar:tasksHub.title' });
  await waitFor(() => expect(document.activeElement).toBe(hubDialog));
  expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'common:buttons.close' }));
});

it('closes on backdrop clicks but not when a drag from the panel ends on the backdrop', async () => {
  render(<TasksHubHarness />);
  fireEvent.click(await screen.findByTitle('open-tasks-hub'));

  const hubDialog = await screen.findByRole('dialog', { name: 'sidebar:tasksHub.title' });
  const backdrop = hubDialog.parentElement;
  expect(backdrop).toBeTruthy();

  // Text selection starting inside the panel and released on the backdrop must not close.
  fireEvent.mouseDown(hubDialog);
  fireEvent.click(backdrop!);
  expect(screen.getByRole('dialog', { name: 'sidebar:tasksHub.title' })).toBeTruthy();

  // Pressing and releasing both on the backdrop closes the hub.
  fireEvent.mouseDown(backdrop!);
  fireEvent.click(backdrop!);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('closes on Escape and defers Escape to a modal layer portaled after the hub', async () => {
  render(<TasksHubHarness />);
  fireEvent.click(await screen.findByTitle('open-tasks-hub'));

  await screen.findByRole('dialog', { name: 'sidebar:tasksHub.title' });

  // A modal layer mounted after the hub claims Escape first.
  const nestedModal = document.createElement('div');
  nestedModal.setAttribute('role', 'dialog');
  nestedModal.setAttribute('aria-modal', 'true');
  document.body.appendChild(nestedModal);
  try {
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'sidebar:tasksHub.title' })).toBeTruthy();
  } finally {
    nestedModal.remove();
  }

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('lists delayed messages with their session context, badges the count, cancels, and navigates', async () => {
  const cancelSpy = vi.spyOn(api.scheduledMessages, 'cancel').mockImplementation(
    async () => Response.json({ success: true, data: { cancelled: true } }),
  );
  vi.spyOn(api.scheduledMessages, 'list').mockImplementation(
    async () => Response.json({
      success: true,
      data: [
        {
          id: 'msg-faye',
          sessionId: 'sess-faye-1',
          content: 'remind me about the review',
          options: {},
          scheduledFor: '2026-12-28T09:00:00.000Z',
          status: 'pending',
          failureReason: null,
          projectPath: '/workspaces/Faye',
          provider: 'claude',
          sessionTitle: 'Faye chat',
          createdAt: '2026-12-27T00:00:00.000Z',
        },
      ],
    }),
  );

  const onNavigateToSession = vi.fn();
  render(<TasksHubHarness onNavigateToSession={onNavigateToSession} />);

  // The entry button carries the waiting count before the hub is even opened.
  expect((await screen.findByTestId('delayed-badge')).textContent).toBe('1');
  fireEvent.click(screen.getByTitle('open-tasks-hub'));

  // The message card shows its conversation context next to the recurring jobs.
  expect(await screen.findByText('remind me about the review')).toBeTruthy();
  expect(screen.getByText('Faye chat')).toBeTruthy();
  // Heading and the count badge's sr-only label share the text, so assert either exists.
  expect(screen.getAllByText('messages.heading').length).toBeGreaterThan(0);

  fireEvent.click(screen.getByRole('button', { name: 'messages.cancel' }));
  await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith('msg-faye'));

  fireEvent.click(screen.getByRole('button', { name: 'messages.openSession' }));
  expect(onNavigateToSession).toHaveBeenCalledWith('sess-faye-1', '/workspaces/Faye', 'claude');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
