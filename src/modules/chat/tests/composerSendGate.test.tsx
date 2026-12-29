import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChatComposer from '@/modules/chat/composer/ChatComposer';
import { createAttachmentUploadQueue } from '@/modules/chat/utils/attachmentUploadQueue';
import type { ComposerAttachmentBlock } from '@/shared/types';

vi.mock('@/shared/hooks/useAsrModel', () => ({ useAsrModel: () => null }));

type Props = ComponentProps<typeof ChatComposer>;

const noop = () => undefined;

const renderComposer = (overrides: Partial<Props> & { attachmentBlock?: ComposerAttachmentBlock }) => {
  const queue = createAttachmentUploadQueue(() => new Promise(noop));
  const props = {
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
    slashCommandsCount: 0,
    onToggleCommandMenu: noop,
    hasInput: true,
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
    input: 'hello',
    onInputChange: noop,
    onTextareaClick: noop,
    onTextareaKeyDown: noop,
    onTextareaPaste: noop,
    onTextareaScrollSync: noop,
    onTextareaInput: noop,
    placeholder: 'Message',
    isTextareaExpanded: false,
    ...overrides,
  } as Props;
  render(<ChatComposer {...props} />);
};

describe('ChatComposer send gate', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('submits from the ready composer button', () => {
    const onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    const onAbortSession = vi.fn();
    renderComposer({ onSubmit, onAbortSession });
    const send = screen.getByLabelText(/^input\.send/);
    expect(send).toHaveProperty('disabled', false);
    expect(send).toHaveProperty('type', 'submit');
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onAbortSession).not.toHaveBeenCalled();
  });

  it('stops a running reply without submitting the empty composer', () => {
    const onSubmit = vi.fn();
    const onAbortSession = vi.fn();
    renderComposer({ isLoading: true, canAbortSession: true, input: '', hasInput: false, onSubmit, onAbortSession });
    const stop = screen.getByLabelText('input.stop');
    expect(stop).toHaveProperty('type', 'button');
    fireEvent.click(stop);
    expect(onAbortSession).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([null, 'uploading'] as const)('shares send options across widths with attachment state %s', (attachmentBlock) => {
    const onSteerFromComposer = vi.fn();
    renderComposer({
      attachmentBlock, isReplyInFlight: true, supportsSteering: true, onSteerFromComposer,
      supportsSideQuestions: true, sideQuestionSessionId: 'session', onAskSideQuestion: noop,
      onScheduleTask: noop,
    });
    const trigger = screen.getByLabelText('Send options');
    expect(trigger.className).not.toContain('sm:hidden');
    expect(screen.queryByLabelText('Send into the running Claude turn')).toBeNull();
    expect(screen.queryByLabelText('Side question · not part of the session')).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByText('Schedule send')).toBeTruthy();
    expect(screen.getByText('Side question').closest('button')?.disabled).toBe(Boolean(attachmentBlock));
    fireEvent.click(screen.getByText('Steer'));
    expect(onSteerFromComposer).toHaveBeenCalledTimes(attachmentBlock ? 0 : 1);
  });

  it.each(['ctrlKey', 'metaKey'])('steers with %s + Shift + Enter only once', (modifier) => {
    const onSteerFromComposer = vi.fn();
    const onTextareaKeyDown = vi.fn();
    renderComposer({ isReplyInFlight: true, supportsSteering: true, onSteerFromComposer, onTextareaKeyDown });
    const input = screen.getByPlaceholderText('Message');
    const shortcut = { key: 'Enter', shiftKey: true, [modifier]: true };
    fireEvent.keyDown(input, { ...shortcut, isComposing: true });
    fireEvent.keyDown(input, { ...shortcut, repeat: true });
    expect(onSteerFromComposer).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, shortcut)).toBe(false);
    expect(onSteerFromComposer).toHaveBeenCalledTimes(1);
    expect(onTextareaKeyDown).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onTextareaKeyDown).toHaveBeenCalledTimes(1);
  });

  it.each([
    { isReplyInFlight: false }, { supportsSteering: false }, { isSubmitting: true },
    { attachmentBlock: 'uploading' as const }, { input: '' },
  ])('does not send with the steer shortcut when unavailable (%j)', (overrides) => {
    const onSteerFromComposer = vi.fn();
    const onTextareaKeyDown = vi.fn();
    renderComposer({ isReplyInFlight: true, supportsSteering: true, onSteerFromComposer, onTextareaKeyDown, ...overrides });
    fireEvent.keyDown(screen.getByPlaceholderText('Message'), { key: 'Enter', ctrlKey: true, shiftKey: true });
    expect(onSteerFromComposer).not.toHaveBeenCalled();
    expect(onTextareaKeyDown).not.toHaveBeenCalled();
  });

  it('disables send while attachments upload and says why', () => {
    renderComposer({ attachmentBlock: 'uploading' });
    expect(screen.getByLabelText('input.attachments.stillUploading')).toHaveProperty('disabled', true);
  });

  it('disables send while an attachment has failed and says why', () => {
    renderComposer({ attachmentBlock: 'failed' });
    expect(screen.getByLabelText('input.attachments.needsAttention')).toHaveProperty('disabled', true);
  });

  it('never turns the blocked button into Stop during a running turn', () => {
    renderComposer({
      attachmentBlock: 'uploading',
      isLoading: true,
      canAbortSession: true,
      isInputBlocked: true,
      hasActiveBackgroundTasks: false,
    });
    const button = screen.getByLabelText('input.attachments.stillUploading');
    expect(button).toHaveProperty('disabled', true);
    expect(button.querySelector('.fill-current')).toBeNull();
  });

  it('opens the token breakdown from the mobile footer usage button', () => {
    const onShowTokenUsage = vi.fn();
    renderComposer({ onShowTokenUsage });
    // The status line is a passive reading now, so the footer icon button is
    // the phones' entry. It and the desktop chip share the aria-label; the
    // button is the first of the two in the footer's DOM order (the ＋ trigger
    // before it carries a different label).
    const [mobileEntry] = screen.getAllByLabelText('misc.showTokenUsage');
    fireEvent.click(mobileEntry);
    expect(onShowTokenUsage).toHaveBeenCalledTimes(1);
  });
});
