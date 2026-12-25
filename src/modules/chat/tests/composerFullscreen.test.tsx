import assert from 'node:assert/strict';

import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, test, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
    }),
  };
});

vi.mock('@/modules/chat/hooks/useVoiceAvailable', () => ({
  useVoiceAvailable: () => false,
}));

vi.mock('@/modules/chat/hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({
    state: 'idle',
    toggle: vi.fn(),
    stop: vi.fn(),
  }),
}));

vi.mock('@/modules/chat/utils/approvalNoteStatusStore', () => ({
  useApprovalNoteStatuses: () => [],
}));

import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { createAttachmentUploadQueue } from '@/modules/chat/utils/attachmentUploadQueue';
import type { ComposerAttachmentQueue } from '@/shared/types';

function createAttachmentQueueStub(): ComposerAttachmentQueue {
  return createAttachmentUploadQueue(async () => {
    throw new Error('not used in fullscreen test');
  });
}

function renderComposer(overrides: Partial<React.ComponentProps<typeof ChatComposer>> = {}) {
  const textareaRef = createRef<HTMLTextAreaElement>();
  const inputHighlightRef = createRef<HTMLDivElement>();
  const props: React.ComponentProps<typeof ChatComposer> = {
    pendingPermissionRequests: [],
    handlePermissionDecision: vi.fn(),
    handleGrantToolPermission: () => ({ success: true }),
    sessionId: 'session-1',
    activity: null,
    isLoading: false,
    canAbortSession: false,
    onAbortSession: vi.fn(),
    onAbortBackgroundTasks: vi.fn(),
    permissionMode: 'default',
    availablePermissionModes: ['default'],
    onSelectPermissionMode: vi.fn(),
    provider: 'claude',
    providerLabel: 'Claude',
    effort: '',
    availableEffortOptions: [],
    onSelectEffort: vi.fn(),
    model: 'claude-sonnet-4-6',
    availableModelOptions: [],
    onSelectModel: vi.fn(),
    modelsLoading: false,
    modelsError: false,
    onReloadModels: vi.fn(),
    tokenBudget: null,
    onShowTokenUsage: vi.fn(),
    slashCommandsCount: 0,
    onToggleCommandMenu: vi.fn(),
    hasInput: true,
    onClearInput: vi.fn(),
    onSubmit: vi.fn((event) => {
      event.preventDefault();
    }),
    isSubmitting: false,
    isDragActive: false,
    queuedDraft: null,
    onEditQueuedDraft: vi.fn(),
    isEditingSentMessage: false,
    onCancelEditMessage: vi.fn(),
    scheduledMessages: [],
    scheduledJobsEnabled: false,
    onScheduleMessage: vi.fn(),
    onScheduleTask: vi.fn(),
    onRecallScheduledMessage: vi.fn(),
    onCancelScheduledMessage: vi.fn(),
    supportsNativeScheduling: false,
    onDeleteQueuedDraft: vi.fn(),
    attachments: [],
    attachmentQueue: createAttachmentQueueStub(),
    attachmentBlock: null,
    showFileDropdown: false,
    filteredFiles: [],
    selectedFileIndex: 0,
    onSelectFile: vi.fn(),
    filteredCommands: [],
    selectedCommandIndex: 0,
    onCommandSelect: vi.fn(),
    onCloseCommandMenu: vi.fn(),
    isCommandMenuOpen: false,
    frequentCommands: [],
    getRootProps: () => ({}),
    getInputProps: () => ({}),
    openAttachmentPicker: vi.fn(),
    inputHighlightRef,
    renderInputWithMentions: (text) => text,
    textareaRef,
    input: 'Line 1\nLine 2\nLine 3',
    onInputChange: vi.fn(),
    onTextareaClick: vi.fn(),
    onTextareaKeyDown: vi.fn(),
    onTextareaPaste: vi.fn(),
    onTextareaScrollSync: vi.fn(),
    onTextareaInput: vi.fn(),
    placeholder: 'Type a message...',
    isTextareaExpanded: true,
    backgroundSendPrompt: null,
    onResolveBackgroundSendPrompt: vi.fn(),
    ...overrides,
  };

  return {
    ...render(<ChatComposer {...props} />),
    props,
  };
}

describe('ChatComposer fullscreen editor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('hides the expand button until input exceeds two lines', () => {
    renderComposer({ isTextareaExpanded: false, input: 'Short text' });
    assert.equal(screen.queryByRole('button', { name: 'Fullscreen editor' }), null);
  });

  test('applies 3-line mobile and 6-line desktop max-height classes in compact mode and drops them in fullscreen', () => {
    renderComposer({ isTextareaExpanded: true });
    const textarea = screen.getByPlaceholderText('Type a message...');
    assert.ok(textarea.className.includes('max-h-[5.5rem]'));
    assert.ok(textarea.className.includes('sm:max-h-[10rem]'));

    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen editor' }));
    assert.equal(textarea.className.includes('max-h-[5.5rem]'), false);
    assert.equal(textarea.className.includes('sm:max-h-[10rem]'), false);
  });

  test('toggles fullscreen in-place while preserving the same textarea node and re-measuring on exit', () => {
    const onTextareaInput = vi.fn();
    const { container } = renderComposer({ isTextareaExpanded: true, onTextareaInput });

    const textareaBefore = screen.getByPlaceholderText('Type a message...');
    const expandButton = screen.getByRole('button', { name: 'Fullscreen editor' });
    fireEvent.click(expandButton);

    const root = container.firstElementChild as HTMLElement;
    assert.equal(root.dataset.composerFullscreen, 'true');
    assert.ok(root.hasAttribute('data-escape-layer'));
    const textareaDuring = screen.getByPlaceholderText('Type a message...');
    assert.equal(textareaDuring, textareaBefore);
    assert.equal(textareaDuring.dataset.fullscreenEditor, 'true');

    const collapseButton = screen.getByRole('button', { name: 'Exit fullscreen' });
    fireEvent.click(collapseButton);

    assert.equal(root.dataset.composerFullscreen, undefined);
    assert.equal(textareaBefore.dataset.fullscreenEditor, undefined);
    assert.equal(onTextareaInput.mock.calls.length, 1);
  });

  test('exits fullscreen on Escape without propagating, but yields when an inner menu is open', () => {
    const documentEscape = vi.fn();
    document.addEventListener('keydown', documentEscape, { capture: true });

    try {
      const { container, rerender, props } = renderComposer({ isTextareaExpanded: true });
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen editor' }));

      // With command menu open, Escape should not close fullscreen.
      rerender(<ChatComposer {...props} isCommandMenuOpen={true} />);
      fireEvent.keyDown(window, { key: 'Escape' });
      assert.equal((container.firstElementChild as HTMLElement).dataset.composerFullscreen, 'true');

      // Once inner menus are closed, Escape exits fullscreen and stops before document listeners.
      rerender(<ChatComposer {...props} isCommandMenuOpen={false} />);
      documentEscape.mockClear();
      fireEvent.keyDown(window, { key: 'Escape' });
      assert.equal((container.firstElementChild as HTMLElement).dataset.composerFullscreen, undefined);
      assert.equal(documentEscape.mock.calls.length, 0);
    } finally {
      document.removeEventListener('keydown', documentEscape, { capture: true });
    }
  });

  test('exits fullscreen on submit, but stays fullscreen when user clicks Clear', () => {
    const { container, rerender, props } = renderComposer({ isTextareaExpanded: true });
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen editor' }));
    const root = container.firstElementChild as HTMLElement;
    assert.equal(root.dataset.composerFullscreen, 'true');

    // Clicking Clear should keep the user in fullscreen to write a replacement draft.
    fireEvent.click(screen.getByRole('button', { name: 'Clear input' }));
    rerender(<ChatComposer {...props} input="" hasInput={false} />);
    assert.equal(root.dataset.composerFullscreen, 'true');

    // Restoring draft and submitting exits fullscreen automatically.
    rerender(<ChatComposer {...props} input={'Line 1\nLine 2\nLine 3'} hasInput={true} />);
    const form = container.querySelector('form') as HTMLFormElement;
    fireEvent.submit(form);
    assert.equal(root.dataset.composerFullscreen, undefined);
  });
});
