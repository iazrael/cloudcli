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

const asrModelFixture = vi.hoisted(() => ({ status: 'ready', error: undefined as string | undefined }));
const voiceFixture = vi.hoisted(() => ({
  state: 'idle', text: '', error: null as string | null,
  toggle: vi.fn(), cancel: vi.fn(), start: vi.fn(), finish: vi.fn(), dismiss: vi.fn(),
  submittedDraftRef: { current: null as string | null },
}));
vi.mock('@/shared/hooks/useAsrModel', () => ({
  useAsrModel: () => asrModelFixture,
}));

vi.mock('@/modules/chat/hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ ...voiceFixture }),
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
    voiceFixture.state = 'idle'; voiceFixture.text = ''; voiceFixture.error = null;
  });

  test('silent recording hint expires even when the composer rerenders', () => {
    vi.useFakeTimers();
    try {
      voiceFixture.error = 'empty';
      voiceFixture.dismiss.mockClear();
      const { props, rerender } = renderComposer();
      vi.advanceTimersByTime(1000);
      rerender(<ChatComposer {...props} providerLabel="changed" />);
      assert.equal(voiceFixture.dismiss.mock.calls.length, 0);
      vi.advanceTimersByTime(800);
      assert.equal(voiceFixture.dismiss.mock.calls.length, 1);
    } finally {
      vi.useRealTimers();
    }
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

  test('voice keeps the composer body editable-locked, keeps subtitles out of the surface and restores the same textarea on cancel or uncertainty', () => {
    const {container, props, rerender} = renderComposer({
      voiceScope:'session-1', voiceAccount:'1', prepareVoiceTarget:async()=>({sessionId:'session-1',options:{}}),
      openAsyncQuestions:[], input:'keep draft', hasInput:true,
    });
    const textarea=screen.getByPlaceholderText('Type a message...') as HTMLTextAreaElement;
    textarea.focus();
    for (const state of ['connecting','recording','finalizing']) {
      voiceFixture.state=state; voiceFixture.text='real subtitle';
      rerender(<ChatComposer {...props} providerLabel={state}/>);
      assert.ok(container.querySelector('.voice-dock-row'));
      assert.ok(!textarea.classList.contains('composer-text-column'));
      assert.ok(textarea.readOnly && !textarea.disabled);
      assert.equal(textarea.value,'keep draft');
      assert.notEqual(document.activeElement,textarea);
      fireEvent.keyDown(textarea,{key:'Enter'});
      fireEvent.change(textarea,{target:{value:'overwritten'}});
      fireEvent.paste(textarea);
      assert.equal(screen.queryByRole('button',{name:'Clear input'}),null);
      if (state === 'recording') {
        const cancel = screen.getByRole('button',{name:'voice.cancel'});
        assert.ok(cancel.className.includes('voice-dock-cancel'));
        fireEvent.click(cancel);
      }
      fireEvent.submit(container.querySelector('form')!);
    }
    assert.equal((props.onInputChange as ReturnType<typeof vi.fn>).mock.calls.length,0);
    assert.equal((props.onTextareaKeyDown as ReturnType<typeof vi.fn>).mock.calls.length,0);
    assert.equal((props.onTextareaPaste as ReturnType<typeof vi.fn>).mock.calls.length,0);
    assert.equal((props.onClearInput as ReturnType<typeof vi.fn>).mock.calls.length,0);
    assert.equal(voiceFixture.cancel.mock.calls.length,1);
    assert.equal((props.onSubmit as ReturnType<typeof vi.fn>).mock.calls.length,0);
    voiceFixture.state='uncertain'; voiceFixture.text=''; voiceFixture.error='uncertain';
    rerender(<ChatComposer {...props} providerLabel='uncertain'/>);
    assert.equal(container.querySelector('.voice-dock-row'),null);
    assert.equal(textarea.disabled,false);
    assert.equal(textarea.value,'keep draft');
    assert.ok(screen.getAllByText('voice.checkStatus').length);
    fireEvent.click(screen.getByRole('button',{name:'voice.dismiss'}));
    assert.equal(voiceFixture.dismiss.mock.calls.length,1);
    voiceFixture.state='idle'; voiceFixture.error='capture_stalled';
    rerender(<ChatComposer {...props} providerLabel='capture_stalled'/>);
    assert.equal(screen.getByRole('alert').textContent, 'voice.captureStalled');
    voiceFixture.state='idle'; voiceFixture.error=null;
    rerender(<ChatComposer {...props}/>);
    assert.equal(screen.getByPlaceholderText('Type a message...'),textarea);
    assert.equal(textarea.value,'keep draft');
  });
  test('voice dictation writes into the draft after the original text and settles the draft per outcome', () => {
    // Simulates the ChatInterface side: onVoiceDraftReplace becomes the new draft value.
    let input = 'keep draft';
    const replace = vi.fn((text: string, _scope: string | null) => { input = text; });
    const {props, rerender} = renderComposer({
      voiceScope:'session-1', voiceAccount:'1', prepareVoiceTarget:async()=>({sessionId:'session-1',options:{}}),
      openAsyncQuestions:[], input, hasInput:true, onVoiceDraftReplace: replace,
    });
    const textarea=screen.getByPlaceholderText('Type a message...') as HTMLTextAreaElement;
    // ChatComposer is memoized; the external voice fixture mutates invisibly to it, so each
    // sync nudges a benign prop to get past the memo bail-out (the real hook re-renders internally).
    let bump = 0;
    const sync=() => { bump += 1; rerender(<ChatComposer {...props} input={input} hasInput={Boolean(input.trim())} placeholder={`Type a message...${' '.repeat(bump)}`}/>); };

    voiceFixture.state='connecting';
    sync();
    voiceFixture.state='recording'; voiceFixture.text='你好';
    sync();
    assert.equal(replace.mock.calls[0]?.[0], 'keep draft\n你好');
    assert.equal(replace.mock.calls[0]?.[1], 'session-1');
    sync();
    assert.equal(textarea.value, 'keep draft\n你好');
    voiceFixture.text='你好世界';
    sync();
    assert.equal(input, 'keep draft\n你好世界');

    // Accepted: the transcript became the sent message, so the draft returns to the original.
    voiceFixture.state='idle'; voiceFixture.text=''; voiceFixture.error=null;
    sync();
    assert.equal(input, 'keep draft');
    sync();
    assert.equal(textarea.value, 'keep draft');

    // Recoverable failure after speaking: the dictated text stays as the draft.
    voiceFixture.state='recording'; voiceFixture.text='内容';
    sync();
    voiceFixture.state='idle'; voiceFixture.text='内容'; voiceFixture.error='connection';
    sync();
    assert.equal(input, 'keep draft\n内容');

    // Uncertain parks the draft without the transcript; a later failure writes it back.
    voiceFixture.state='recording'; voiceFixture.text='口语';
    sync();
    voiceFixture.state='uncertain'; voiceFixture.text=''; voiceFixture.error='uncertain';
    sync();
    assert.equal(input, 'keep draft\n内容');
    voiceFixture.state='idle'; voiceFixture.text='口语'; voiceFixture.error='connection';
    sync();
    assert.equal(input, 'keep draft\n内容\n口语');

    // Edits made during the uncertain window survive the settle: accepted must not
    // blindly restore the pre-voice draft over them.
    voiceFixture.state='recording'; voiceFixture.text='新听写';
    sync();
    voiceFixture.state='uncertain'; voiceFixture.text=''; voiceFixture.error='uncertain';
    sync();
    input = 'keep draft 手改过';
    sync();
    voiceFixture.state='idle'; voiceFixture.text=''; voiceFixture.error=null;
    sync();
    assert.equal(input, 'keep draft 手改过');

    // A foreign draft write during recording (quote recall) is re-based onto, not clobbered.
    voiceFixture.state='recording'; voiceFixture.text='甲';
    sync();
    assert.equal(input, 'keep draft 手改过\n甲');
    input = 'keep draft 手改过 [引用内容]';
    sync();
    voiceFixture.text='甲乙';
    sync();
    assert.equal(input, 'keep draft 手改过 [引用内容]\n甲乙');
  });
  test('voice mapping pauses on session switch and settles into the original session only', () => {
    let input = 'keep draft';
    let currentScope = 'session-1';
    let oldScopeDraft: string | null = null;
    // Mimics the ChatInterface side: same-scope writes go into the box, cross-scope
    // settles only touch the old session's stored draft.
    const replace = vi.fn((text: string, scope: string | null) => {
      if (scope === currentScope) input = text; else oldScopeDraft = text;
    });
    const {props, rerender} = renderComposer({
      voiceScope:'session-1', voiceAccount:'1', prepareVoiceTarget:async()=>({sessionId:'session-1',options:{}}),
      openAsyncQuestions:[], input, hasInput:true, onVoiceDraftReplace: replace,
    });
    let bump = 0;
    const rerenderWith = (scope: string, overrides: Record<string, unknown> = {}) => {
      bump += 1;
      rerender(<ChatComposer {...props} voiceScope={scope} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} {...overrides}/>);
    };
    voiceFixture.state='recording'; voiceFixture.text='口语';
    rerenderWith('session-1');
    assert.equal(replace.mock.calls[0]?.[0], 'keep draft\n口语');
    assert.equal(replace.mock.calls[0]?.[1], 'session-1');
    // Switch to another session: the live mapping must not spill into the new box.
    currentScope = 'session-2';
    input = '别的会话的草稿';
    rerenderWith('session-2');
    assert.equal(replace.mock.calls.length, 1);
    voiceFixture.text='口语续';
    rerenderWith('session-2');
    assert.equal(replace.mock.calls.length, 1);
    // The turn ends: settle routes the original session's stored draft back to session-1,
    // restored to the pre-voice draft (the transcript went out as the message).
    voiceFixture.state='idle'; voiceFixture.text=''; voiceFixture.error=null;
    rerenderWith('session-2');
    assert.equal(oldScopeDraft, 'keep draft');
    assert.equal(replace.mock.calls[1]?.[1], 'session-1');
    assert.equal(input, '别的会话的草稿');
  });
  test('clear-text is an editor action even without ASR, disappears on empty draft and does not submit', () => {
    const {container, props, rerender} = renderComposer({input:'draft text', hasInput:true, isTextareaExpanded:false});
    const body = container.querySelector('[data-slot="prompt-input-body"]')!;
    const button = screen.getByRole('button',{name:'Clear input'});
    assert.ok(body.contains(button));
    assert.ok(button.className.includes('composer-corner-action'));
    assert.ok(screen.getByPlaceholderText('Type a message...').className.includes('composer-text-column'));
    fireEvent.click(button);
    assert.equal((props.onClearInput as ReturnType<typeof vi.fn>).mock.calls.length,1);
    assert.equal((props.onSubmit as ReturnType<typeof vi.fn>).mock.calls.length,0);
    rerender(<ChatComposer {...props} input="" hasInput={false}/>);
    assert.equal(screen.queryByRole('button',{name:'Clear input'}),null);
    assert.ok(!screen.getByPlaceholderText('Type a message...').classList.contains('composer-text-column'));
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
  test('keeps voice button mounted but disabled on transient status-unavailable poll failure without cancelling active recording', () => {
    vi.stubGlobal('isSecureContext', true);
    const prepareVoiceTarget = vi.fn();
    try {
      asrModelFixture.status = 'ready';
      asrModelFixture.error = 'status-unavailable';
      voiceFixture.state = 'idle';
      voiceFixture.cancel.mockClear();

      const { rerender, props } = renderComposer({
        voiceAccount: '1',
        voiceScope: 'session-1',
        prepareVoiceTarget,
      });
      const micButton = screen.getByRole('button', { name: 'voice.startHint' }) as HTMLButtonElement;
      assert.equal(micButton.disabled, true);

      // While actively recording, transient status-unavailable must NOT cancel recording or disable stop.
      voiceFixture.state = 'recording';
      rerender(<ChatComposer {...props} placeholder="Type a message... " voiceAccount="1" voiceScope="session-1" prepareVoiceTarget={prepareVoiceTarget} />);
      const stopButton = screen.getByRole('button', { name: 'voice.stopRecording' }) as HTMLButtonElement;
      assert.equal(stopButton.disabled, false);
      assert.equal(voiceFixture.cancel.mock.calls.length, 0);
    } finally {
      asrModelFixture.status = 'ready';
      asrModelFixture.error = undefined;
      voiceFixture.state = 'idle';
      vi.unstubAllGlobals();
    }
  });
});
