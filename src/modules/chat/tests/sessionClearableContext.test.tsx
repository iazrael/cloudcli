import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { createAttachmentUploadQueue } from '@/modules/chat/utils/attachmentUploadQueue';
import { hasSessionClearableContext } from '@/modules/chat/utils/sessionClearableContext';
import type { ChatMessage } from '@/shared/types';

vi.mock('@/shared/hooks/useAsrModel', () => ({ useAsrModel: () => null }));

type ComposerProps = ComponentProps<typeof ChatComposer>;

const noop = () => undefined;

function row(fields: Partial<ChatMessage> & Pick<ChatMessage, 'type'>): ChatMessage {
  return {
    id: fields.id ?? 'msg-1',
    timestamp: '2026-12-26T00:00:00.000Z',
    content: 'text',
    ...fields,
  };
}

function renderComposer(overrides: Partial<ComposerProps> = {}) {
  const queue = createAttachmentUploadQueue(() => new Promise(noop));
  const props = {
    sessionId: 'session-1',
    pendingPermissionRequests: [],
    handlePermissionDecision: noop,
    handleGrantToolPermission: () => ({ success: true }),
    activity: null,
    isLoading: false,
    canAbortSession: false,
    onAbortSession: noop,
    onAbortBackgroundTasks: noop,
    permissionMode: 'default',
    availablePermissionModes: ['default'],
    onSelectPermissionMode: noop,
    provider: 'claude',
    providerLabel: 'Claude',
    effort: 'default',
    availableEffortOptions: [],
    onSelectEffort: noop,
    model: 'test',
    availableModelOptions: [],
    onSelectModel: noop,
    modelsLoading: false,
    modelsError: false,
    onReloadModels: noop,
    tokenBudget: null,
    onShowTokenUsage: noop,
    onCompactContext: vi.fn(),
    onClearContext: vi.fn(),
    canClearContext: true,
    slashCommandsCount: 0,
    onToggleCommandMenu: noop,
    hasInput: false,
    onClearInput: noop,
    onSubmit: noop,
    isSubmitting: false,
    isDragActive: false,
    queuedDraft: null,
    onEditQueuedDraft: noop,
    isEditingSentMessage: false,
    onCancelEditMessage: noop,
    scheduledMessages: [],
    scheduledJobsEnabled: false,
    onScheduleMessage: noop,
    onRecallScheduledMessage: noop,
    onCancelScheduledMessage: noop,
    onDeleteQueuedDraft: noop,
    attachments: [],
    attachmentQueue: queue,
    attachmentBlock: null,
    showFileDropdown: false,
    filteredFiles: [],
    selectedFileIndex: 0,
    onSelectFile: noop,
    filteredCommands: [],
    selectedCommandIndex: 0,
    onCommandSelect: noop,
    onCloseCommandMenu: noop,
    isCommandMenuOpen: false,
    frequentCommands: [],
    getRootProps: () => ({}),
    getInputProps: () => ({}),
    openAttachmentPicker: noop,
    inputHighlightRef: createRef(),
    renderInputWithMentions: (text: string) => text,
    textareaRef: createRef(),
    input: '',
    onInputChange: noop,
    onTextareaClick: noop,
    onTextareaKeyDown: noop,
    onTextareaPaste: noop,
    onTextareaScrollSync: noop,
    onTextareaInput: noop,
    placeholder: 'Message',
    isTextareaExpanded: false,
    ...overrides,
  } as ComposerProps;

  return render(<ChatComposer {...props} />);
}

describe('hasSessionClearableContext', () => {
  it('returns false when no session id exists or the route session has not bound yet', () => {
    const messages = [row({ id: 'u1', type: 'user' }), row({ id: 'a1', type: 'assistant' })];
    expect(hasSessionClearableContext({ sessionId: null, messages })).toBe(false);
    expect(hasSessionClearableContext({ sessionId: 's1', routeSessionId: 's2', messages })).toBe(false);
  });

  it('returns false for an empty session, even with ephemeral local notices or side questions', () => {
    expect(hasSessionClearableContext({ sessionId: 's1', messages: [] })).toBe(false);
    expect(
      hasSessionClearableContext({
        sessionId: 's1',
        messages: [
          row({ id: 'local_1700000000_abc', type: 'error', content: 'Socket disconnected' }),
          row({ id: 'local_1700000001_def', type: 'assistant', content: 'Nothing to clear yet' }),
          row({
            id: 'side-question-q-1',
            type: 'user',
            sideQuestion: { sideQuestionId: '1', sessionId: 's1', status: 'done' },
          }),
        ],
      }),
    ).toBe(false);
  });

  it('returns true when the active segment contains conversation turns', () => {
    expect(
      hasSessionClearableContext({
        sessionId: 's1',
        routeSessionId: 's1',
        messages: [row({ id: 'u1', type: 'user' }), row({ id: 'a1', type: 'assistant' })],
      }),
    ).toBe(true);
  });

  it('returns false when the session ends at a contextCleared divider (including trailing side questions or errors)', () => {
    const clearedDivider = row({
      id: 'context_cleared_seg1',
      type: 'assistant',
      content: 'Context cleared',
      contextCleared: true,
    });
    expect(
      hasSessionClearableContext({
        sessionId: 's1',
        messages: [row({ id: 'u1', type: 'user' }), row({ id: 'a1', type: 'assistant' }), clearedDivider],
      }),
    ).toBe(false);

    expect(
      hasSessionClearableContext({
        sessionId: 's1',
        messages: [
          row({ id: 'u1', type: 'user' }),
          clearedDivider,
          row({
            id: 'side-question-a-1',
            type: 'assistant',
            sideQuestion: { sideQuestionId: '1', sessionId: 's1', status: 'done' },
          }),
          row({ id: 'local_1700000002_err', type: 'error', content: 'Transient error' }),
        ],
      }),
    ).toBe(false);
  });

  it('returns true again once a new turn follows a contextCleared divider', () => {
    expect(
      hasSessionClearableContext({
        sessionId: 's1',
        messages: [
          row({ id: 'u1', type: 'user' }),
          row({ id: 'context_cleared_seg1', type: 'assistant', contextCleared: true }),
          row({ id: 'u2', type: 'user', content: 'Fresh segment prompt' }),
        ],
      }),
    ).toBe(true);
  });
});

describe('ChatComposer clear-context gating', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('disables clear-context in ComposerOverflowMenu when canClearContext is false while keeping compact-context independent', () => {
    renderComposer({ sessionId: 'session-1', canClearContext: false });
    fireEvent.click(screen.getByRole('button', { name: /moreTools|More options/i }));

    const clearItem = screen.getByRole('menuitem', { name: /clearContext|Clear context/i });
    const compactItem = screen.getByRole('menuitem', { name: /compactContext|Compact context/i });
    expect(clearItem).toHaveProperty('disabled', true);
    expect(compactItem).toHaveProperty('disabled', false);
  });

  it('enables clear-context only when sessionId is present, canClearContext is true, and not editing a sent message', () => {
    const view = renderComposer({ sessionId: 'session-1', canClearContext: true, isEditingSentMessage: false });
    fireEvent.click(screen.getByRole('button', { name: /moreTools|More options/i }));
    expect(screen.getByRole('menuitem', { name: /clearContext|Clear context/i })).toHaveProperty('disabled', false);
    view.unmount();

    renderComposer({ sessionId: 'session-1', canClearContext: true, isEditingSentMessage: true });
    fireEvent.click(screen.getByRole('button', { name: /moreTools|More options/i }));
    expect(screen.getByRole('menuitem', { name: /clearContext|Clear context/i })).toHaveProperty('disabled', true);
  });
});
