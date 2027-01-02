import assert from 'node:assert/strict';

import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import ChatComposer from '@/modules/chat/composer/ChatComposer';
import VoiceInputSurface from '@/modules/chat/composer/VoiceInputSurface';
import { createAttachmentUploadQueue } from '@/modules/chat/utils/attachmentUploadQueue';
import enChat from '@/modules/i18n/locales/en/chat.json';
import zhCNChat from '@/modules/i18n/locales/zh-CN/chat.json';
import zhTWChat from '@/modules/i18n/locales/zh-TW/chat.json';
import type { ComposerAttachmentQueue } from '@/shared/types';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        if (options && typeof options.defaultValue === 'string') {
          return options.defaultValue;
        }
        if (options && 'seconds' in options) {
          return `${key}:${String(options.seconds)}`;
        }
        if (options && 'code' in options) {
          return `${key}:${String(options.code)}`;
        }
        return key;
      },
      i18n: {
        exists: (key: string) => {
          const normalized = key.replace(/^chat:/, '');
          const parts = normalized.split('.');
          let current: unknown = enChat;
          for (const part of parts) {
            if (!current || typeof current !== 'object' || !(part in current)) {
              return false;
            }
            current = (current as Record<string, unknown>)[part];
          }
          return typeof current === 'string';
        },
      },
    }),
  };
});

const voiceFixture = vi.hoisted(() => ({
  state: 'idle',
  text: '',
  finalText: '',
  partialText: '',
  error: null as string | null,
  toggle: vi.fn(),
  cancel: vi.fn(),
  interrupt: vi.fn(),
  start: vi.fn(),
  finish: vi.fn(),
  dismiss: vi.fn(),
  submittedDraftRef: { current: null as string | null },
  lastPrepareTarget: null as null | ((signal: AbortSignal, bindTarget: (target: { sessionId: string; options: Record<string, unknown> }) => void) => Promise<unknown>),
  lastAccepted: null as null | ((sessionId: string, attachmentIds?: string[]) => void),
}));

vi.mock('@/shared/hooks/useAsrModel', () => ({
  useAsrModel: () => ({ status: 'ready' }),
}));

vi.mock('@/modules/chat/hooks/useVoiceInput', () => ({
  useVoiceInput: (
    _scope: string | null,
    prepareTarget?: (signal: AbortSignal, bindTarget: (target: { sessionId: string; options: Record<string, unknown> }) => void) => Promise<unknown>,
    onAccepted?: (sessionId: string, attachmentIds?: string[]) => void,
  ) => {
    voiceFixture.lastPrepareTarget = prepareTarget ?? null;
    voiceFixture.lastAccepted = onAccepted ?? null;
    return voiceFixture;
  },
}));

vi.mock('@/modules/chat/utils/approvalNoteStatusStore', () => ({
  useApprovalNoteStatuses: () => [],
}));

function createAttachmentQueueStub(): ComposerAttachmentQueue {
  return createAttachmentUploadQueue(async () => {
    throw new Error('not used in voice interaction test');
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
    scheduledJobsEnabled: true,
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
    input: 'initial draft',
    voiceScope: 'session-1',
    voiceAccount: '1',
    prepareVoiceTarget: async () => ({ sessionId: 'session-1', options: {} }),
    onInputChange: vi.fn(),
    onTextareaClick: vi.fn(),
    onTextareaKeyDown: vi.fn(),
    onTextareaPaste: vi.fn(),
    onTextareaScrollSync: vi.fn(),
    onTextareaInput: vi.fn(),
    placeholder: 'Type a message...',
    isTextareaExpanded: false,
    backgroundSendPrompt: null,
    onResolveBackgroundSendPrompt: vi.fn(),
    openAsyncQuestions: [],
    ...overrides,
  };

  return {
    props,
    ...render(<ChatComposer {...props} />),
  };
}

beforeEach(() => {
  vi.stubGlobal('isSecureContext', true);
});

afterEach(() => {
  voiceFixture.state = 'idle';
  voiceFixture.text = '';
  voiceFixture.finalText = '';
  voiceFixture.partialText = '';
  voiceFixture.error = null;
  voiceFixture.submittedDraftRef.current = null;
  voiceFixture.lastPrepareTarget = null;
  voiceFixture.lastAccepted = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('ChatComposer voice draft migration, persistence, and send gating', () => {
  test('project draft migration to first session keeps subtitles updating and writes failures to the new session', async () => {
    let input = 'project draft';
    const replace = vi.fn((text: string, _scope: string | null) => {
      input = text;
    });
    const prepareTarget = vi.fn(async (_signal: AbortSignal, bindTarget: (target: { sessionId: string; options: Record<string, unknown> }) => void) => {
      const bound = { sessionId: 'session-new-1', options: {} };
      bindTarget(bound);
      return bound;
    });

    const { props, rerender } = renderComposer({
      sessionId: null,
      voiceScope: 'project:p1',
      prepareVoiceTarget: prepareTarget,
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = (scope: string) => {
      bump += 1;
      rerender(
        <ChatComposer
          {...props}
          sessionId={scope.startsWith('project:') ? null : scope}
          voiceScope={scope}
          input={input}
          placeholder={`Type a message...${' '.repeat(bump)}`}
        />,
      );
    };

    voiceFixture.state = 'recording';
    sync('project:p1');

    // Simulate prepareVoiceTarget creating session-new-1 and binding it.
    await act(async () => {
      await voiceFixture.lastPrepareTarget?.(new AbortController().signal, () => {});
    });

    // Host navigates composer scope from project:p1 to session-new-1.
    sync('session-new-1');

    // Live subtitles must continue updating in session-new-1.
    voiceFixture.text = 'hello first session';
    sync('session-new-1');
    expect(input).toBe('project draft\nhello first session');
    expect(replace).toHaveBeenLastCalledWith('project draft\nhello first session', 'session-new-1', { persist: false });

    // Failure must write back to session-new-1, NOT project:p1.
    voiceFixture.state = 'idle';
    voiceFixture.error = 'connection';
    voiceFixture.text = 'hello first session';
    sync('session-new-1');
    expect(replace).toHaveBeenLastCalledWith('project draft\nhello first session', 'session-new-1', { persist: true });
  });

  test('live dictation updates are non-persistent while recoverable failure persists the draft', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken preview';
    sync();
    expect(replace).toHaveBeenLastCalledWith('original text\nspoken preview', 'session-1', { persist: false });

    voiceFixture.state = 'finalizing';
    sync();
    expect(input).toBe('original text\nspoken preview');

    // Recoverable failure must persist the recovered transcript.
    voiceFixture.state = 'idle';
    voiceFixture.error = 'connection';
    voiceFixture.text = 'spoken preview';
    sync();
    expect(replace).toHaveBeenLastCalledWith('original text\nspoken preview', 'session-1', { persist: true });
  });

  test('an accepted voice turn clears the submitted draft from the composer', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();
    expect(input).toBe('original text\nspoken words');

    // The finish frame carried the frozen draft and the receipt confirmed acceptance.
    voiceFixture.submittedDraftRef.current = 'original text';
    voiceFixture.lastAccepted?.('session-1');
    voiceFixture.state = 'idle';
    voiceFixture.text = '';
    sync();
    expect(replace).toHaveBeenLastCalledWith('', 'session-1', { persist: true });
    expect(input).toBe('');
  });

  test('edits parked during the uncertain wait survive an accepted turn', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();

    voiceFixture.submittedDraftRef.current = 'original text';
    // The unknown-outcome window parks the original draft back into the box.
    voiceFixture.state = 'uncertain';
    voiceFixture.text = '';
    sync();
    expect(input).toBe('original text');

    // The user rewrites the parked draft while delivery is unknown; those edits are
    // newer than the submission and must survive the accepted settle untouched.
    input = 'user edited during the wait';
    sync();
    voiceFixture.lastAccepted?.('session-1');
    voiceFixture.state = 'idle';
    voiceFixture.error = null;
    sync();
    expect(input).toBe('user edited during the wait');
    expect(replace).toHaveBeenLastCalledWith('original text', 'session-1', { persist: true });
  });

  test('an accepted turn without a submitted draft keeps the existing restore behavior', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();

    // Older host without the draft capability: nothing was submitted, so the draft stays.
    voiceFixture.submittedDraftRef.current = null;
    voiceFixture.lastAccepted?.('session-1');
    voiceFixture.state = 'idle';
    voiceFixture.text = '';
    sync();
    expect(input).toBe('original text');
    expect(replace).toHaveBeenLastCalledWith('original text', 'session-1', { persist: true });
  });

  test('a draft re-based after the freeze loses only the transcript on acceptance', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();

    // The draft was frozen at release, then a quote recall re-based the draft.
    voiceFixture.submittedDraftRef.current = 'original text';
    input = 'quoted recall text';
    sync();

    voiceFixture.lastAccepted?.('session-1');
    voiceFixture.state = 'idle';
    voiceFixture.text = '';
    sync();
    expect(input).toBe('quoted recall text');
    expect(replace).toHaveBeenLastCalledWith('quoted recall text', 'session-1', { persist: true });
  });

  test('a rejected over-long draft keeps both the draft and the transcript for retry', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();

    voiceFixture.state = 'idle';
    voiceFixture.error = 'draft_too_long';
    voiceFixture.text = 'spoken words';
    sync();
    expect(screen.getByRole('alert').textContent).toBe('voice.errors.draft_too_long');
    expect(input).toBe('original text\nspoken words');
    expect(replace).toHaveBeenLastCalledWith('original text\nspoken words', 'session-1', { persist: true });
  });

  test('a quote appended during recording re-bases without the transient transcript', () => {
    let input = '请检查';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = '这段代码';
    sync();
    expect(input).toBe('请检查\n这段代码');

    // appendQuoteToDraft appends onto the whole mapped box, transient subtitle included.
    input = '请检查\n这段代码\n\n> 引用内容\n\n';
    sync();
    // The re-base strips the live subtitle back out of the frozen draft, then remaps it
    // as the live tail, so the partial recognition can never be sent as draft text too.
    expect(input).toBe('请检查\n\n> 引用内容\n\n\n这段代码');
    expect(replace).toHaveBeenLastCalledWith('请检查\n\n> 引用内容\n\n\n这段代码', 'session-1', { persist: false });
  });

  test('an accepted receipt for another session never clears this turn draft', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();
    voiceFixture.submittedDraftRef.current = 'original text';

    // A receipt recovered for a different session must not stamp this origin: the
    // settled draft is restored instead of cleared.
    voiceFixture.lastAccepted?.('session-2');
    voiceFixture.state = 'idle';
    voiceFixture.text = '';
    sync();
    expect(input).toBe('original text');
    expect(replace).toHaveBeenLastCalledWith('original text', 'session-1', { persist: true });
  });

  test('a foreign write batched with the acceptance is kept whole', () => {
    let input = 'original text';
    const replace = vi.fn((text: string) => {
      input = text;
    });
    const { props, rerender } = renderComposer({
      input,
      onVoiceDraftReplace: replace,
    });

    let bump = 0;
    const sync = () => {
      bump += 1;
      rerender(<ChatComposer {...props} input={input} placeholder={`Type a message...${' '.repeat(bump)}`} />);
    };

    voiceFixture.state = 'recording';
    voiceFixture.text = 'spoken words';
    sync();
    voiceFixture.submittedDraftRef.current = 'original text';
    voiceFixture.lastAccepted?.('session-1');

    // One rerender carries both the acceptance and a foreign write: the write never ran
    // the re-base, so it is treated as newer content and kept instead of cleared.
    input = 'original text\nspoken words\n\n> 批量到达的新引用\n\n';
    voiceFixture.state = 'idle';
    voiceFixture.text = '';
    sync();
    expect(input).toBe('original text\nspoken words\n\n> 批量到达的新引用\n\n');
  });

  test('disables send menu, overflow menu, and schedule controls during active voice recording', () => {
    voiceFixture.state = 'recording';
    const onScheduleMessage = vi.fn();
    const onScheduleTask = vi.fn();
    const { container } = renderComposer({
      input: 'draft text',
      onScheduleMessage,
      onScheduleTask,
      onCompactContext: vi.fn(),
      onClearContext: vi.fn(),
    });

    // Active recording replaces the standard footer with the 3-part dock (left cancel X, center timer+wave, right send ↑).
    const dock = container.querySelector('.voice-dock-row');
    expect(dock).not.toBeNull();
    expect(dock?.getAttribute('data-voice-state')).toBe('recording');
    expect(screen.getByRole('button', { name: 'voice.cancel' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /voice\.stopRecording/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send options' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'input.moreTools' })).toBeNull();
    expect(screen.queryByText(/voice\.tapHint/)).toBeNull();
    expect(screen.queryByText(/voice\.gestureHint/)).toBeNull();
  });

  test('does not show speak-now placeholder while connecting or finalizing', () => {
    voiceFixture.state = 'connecting';
    voiceFixture.text = '';
    const { container, props, rerender } = renderComposer({ input: '' });
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe('');
    expect(container.querySelector('.sr-only[role="status"]')?.textContent).toBe('voice.connecting');

    voiceFixture.state = 'recording';
    rerender(<ChatComposer {...props} input="" providerLabel="rec" />);
    expect(textarea.placeholder).toBe('voice.waitingForSpeech');

    voiceFixture.state = 'finalizing';
    rerender(<ChatComposer {...props} input="" providerLabel="fin" />);
    expect(textarea.placeholder).toBe('voice.transcribing');
  });

  test('renders checking status while uncertain without error, and localized actionable errors for mic_not_ready and interrupted', () => {
    voiceFixture.state = 'uncertain';
    voiceFixture.error = null;
    const { props, rerender } = renderComposer();
    expect(screen.getByText('voice.checkingStatus')).toBeTruthy();

    voiceFixture.state = 'idle';
    voiceFixture.error = 'mic_not_ready';
    rerender(<ChatComposer {...props} providerLabel="e1" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.errors.mic_not_ready');

    voiceFixture.error = 'interrupted';
    rerender(<ChatComposer {...props} providerLabel="e2" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.errors.interrupted');

    voiceFixture.error = 'command_not_supported';
    rerender(<ChatComposer {...props} providerLabel="e2a" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.errors.command_not_supported');

    voiceFixture.error = 'target_rejected';
    rerender(<ChatComposer {...props} providerLabel="e2a2" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.errors.target_rejected');

    voiceFixture.error = 'capture_stalled';
    rerender(<ChatComposer {...props} providerLabel="e2b" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.captureStalled:capture_stalled');

    voiceFixture.error = 'unknown_future_code';
    rerender(<ChatComposer {...props} providerLabel="e3" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.error:unknown_future_code');

    // Raw multi-word DOMException messages with colons/dots never leak verbatim or break i18n lookup.
    voiceFixture.error = "Failed to construct 'AudioContext': limit exceeded.";
    rerender(<ChatComposer {...props} providerLabel="e4" />);
    expect(screen.getByRole('alert').textContent).toBe('voice.error:failed');
  });

  test('ignores transient main-WS prepareVoiceTarget drops mid-recording, uses interrupt on blocking prompts, and allows scrolling long transcripts', () => {
    voiceFixture.state = 'recording';
    voiceFixture.text = 'long dictated paragraph';
    const { container, props, rerender } = renderComposer({
      input: 'long dictated paragraph',
    });
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.className.includes('pointer-events-none')).toBe(false);
    // Focusing while busy immediately blurs so mobile soft keyboard never pops open.
    fireEvent.focus(textarea);
    expect(document.activeElement).not.toBe(textarea);

    // 1. Main chat WS reconnect blip drops prepareVoiceTarget -> must NOT cancel or interrupt active dictation.
    rerender(<ChatComposer {...props} input="long dictated paragraph" prepareVoiceTarget={undefined} />);
    expect(voiceFixture.cancel).not.toHaveBeenCalled();
    expect(voiceFixture.interrupt).not.toHaveBeenCalled();

    // 2. Blocking permission prompt arriving mid-recording calls interrupt() so subtitles survive in draft.
    rerender(
      <ChatComposer
        {...props}
        input="long dictated paragraph"
        pendingPermissionRequests={[{ requestId: 'perm-1', toolName: 'Bash', input: {} } as never]}
      />,
    );
    expect(voiceFixture.interrupt).toHaveBeenCalledTimes(1);
    expect(voiceFixture.cancel).not.toHaveBeenCalled();
  });
});

describe('VoiceInputSurface dock & 90s last-15s amber cue', () => {
  test('renders neutral mic-startup indicator while connecting, then switches to timer, 24-bar waveform, and amber warning without auto-sending', () => {
    vi.useFakeTimers();
    const waveformRef = createRef<HTMLDivElement>();
    const onCancel = vi.fn();

    const { container, rerender } = render(
      <VoiceInputSurface state="connecting" waveformRef={waveformRef} onCancel={onCancel} cancelZone={false} isHolding={false} />,
    );
    expect(screen.getByRole('status').textContent).toBe('voice.connecting');
    expect(container.querySelector('.voice-dock-row')?.getAttribute('data-voice-state')).toBe('connecting');
    expect(container.querySelector('.voice-connecting-stage')).not.toBeNull();
    expect(container.querySelector('.voice-dock-timer')).toBeNull();
    expect(container.querySelectorAll('.voice-history i')).toHaveLength(0);
    expect(screen.queryByText('voice.tapHint')).toBeNull();

    rerender(
      <VoiceInputSurface state="recording" waveformRef={waveformRef} onCancel={onCancel} cancelZone={false} isHolding={true} />,
    );
    expect(container.querySelector('.voice-connecting-stage')).toBeNull();
    expect(container.querySelector('.voice-dock-timer')?.textContent).toBe('00:00');
    expect(container.querySelectorAll('.voice-history i')).toHaveLength(24);
    expect(screen.queryByText('voice.gestureHint')).toBeNull();

    rerender(
      <VoiceInputSurface state="recording" waveformRef={waveformRef} onCancel={onCancel} cancelZone={false} isHolding={false} />,
    );
    expect(screen.queryByText('voice.tapHint')).toBeNull();

    // Advance 74s (16s remaining): warning must not show yet.
    act(() => {
      vi.advanceTimersByTime(74_000);
    });
    expect(container.querySelector('.voice-dock-row')?.getAttribute('data-voice-warning')).toBeNull();

    // Advance to 75s (15s remaining): amber warning activates without auto-cancelling/sending.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(container.querySelector('.voice-dock-row')?.getAttribute('data-voice-warning')).toBe('true');

    // Advance to 90s (0s remaining): still does not auto-cancel or trigger send from surface.
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(container.querySelector('.voice-dock-row')?.getAttribute('data-voice-warning')).toBe('true');
    expect(onCancel).not.toHaveBeenCalled();
  });

  test('switches between primary hero mic on empty draft, secondary linear mic with text, and soft empty shake without red error banner', () => {
    vi.useFakeTimers();
    try {
      voiceFixture.state = 'idle';
      voiceFixture.text = '';
      voiceFixture.finalText = '';
      voiceFixture.partialText = '';
      voiceFixture.error = null;
      const { container, props, rerender } = renderComposer({ input: '', hasInput: false });

      const heroMic = screen.getByRole('button', { name: /voice\.startHint/ });
      const submitRail = container.querySelector('[data-submit-rail="true"]');
      expect(heroMic.getAttribute('data-voice-mode')).toBe('primary');
      expect(submitRail).not.toBeNull();
      expect(submitRail?.getAttribute('data-collapsed')).toBe('true');
      expect(submitRail?.getAttribute('aria-hidden')).toBe('true');
      expect(screen.queryByRole('button', { name: 'Send options' })).toBeNull();

      // Typing reveals send options and keeps the same voice button available.
      rerender(<ChatComposer {...props} input="hello" hasInput={true} />);
      const secondaryMic = screen.getByRole('button', { name: /voice\.startHint/ });
      expect(secondaryMic).toBe(heroMic);
      expect(secondaryMic.getAttribute('data-voice-mode')).toBe('secondary');
      expect(container.querySelector('[data-submit-rail="true"]')).toBe(submitRail);
      expect(submitRail?.getAttribute('data-collapsed')).toBeNull();
      expect(submitRail?.getAttribute('aria-hidden')).toBeNull();
      expect(screen.getByRole('button', { name: 'Send options' })).toBeTruthy();

      // Attachment-only draft (no typed text): keeps Send available for 1-tap file/image submit while keeping secondary mic enabled (emerald linear) once uploaded, and disabled only while uploading.
      const attachedDoc = {
        id: 'att-doc-1',
        file: new File(['report'], 'report.txt', { type: 'text/plain' }),
        status: 'uploading' as const,
      };
      rerender(
        <ChatComposer
          {...props}
          input=""
          hasInput={false}
          attachments={[attachedDoc]}
          attachmentBlock="uploading"
        />,
      );
      const uploadingMic = screen.getByRole('button', { name: /voice\.startHint/ }) as HTMLButtonElement;
      expect(uploadingMic.getAttribute('data-voice-mode')).toBe('secondary');
      expect(uploadingMic.disabled).toBe(true);
      expect(submitRail?.getAttribute('data-collapsed')).toBeNull();

      rerender(
        <ChatComposer
          {...props}
          input=""
          hasInput={false}
          attachments={[{ ...attachedDoc, status: 'done', uploaded: { path: 'report.txt' } }]}
          attachmentBlock={null}
        />,
      );
      const readyAttachmentMic = screen.getByRole('button', { name: /voice\.startHint/ }) as HTMLButtonElement;
      expect(readyAttachmentMic.getAttribute('data-voice-mode')).toBe('secondary');
      expect(readyAttachmentMic.disabled).toBe(false);
      expect(submitRail?.getAttribute('data-collapsed')).toBeNull();

      rerender(<ChatComposer {...props} input="" hasInput={false} isLoading={true} canAbortSession={true} />);
      expect(screen.queryByRole('button', { name: /voice\.startHint/ })).toBeNull();
      expect((screen.getByRole('button', { name: 'input.stop' }) as HTMLButtonElement).disabled).toBe(false);

      rerender(<ChatComposer {...props} input="" hasInput={false} isReplyInFlight={true} />);
      expect(screen.queryByRole('button', { name: /voice\.startHint/ })).toBeNull();

      rerender(<ChatComposer {...props} input="follow up" hasInput={true} isReplyInFlight={true} />);
      expect(screen.queryByRole('button', { name: /voice\.startHint/ })).toBeNull();
      rerender(<ChatComposer {...props} input="follow up" hasInput={true} />);
      expect(screen.getByRole('button', { name: 'Send options' })).toBeTruthy();

      rerender(<ChatComposer {...props} input="" hasInput={false} />);
      expect(screen.getByRole('button', { name: /voice\.startHint/ })).toBe(heroMic);

      // A click from a press begun before the mic appeared must not start recording.
      const toggleCalls = voiceFixture.toggle.mock.calls.length;
      fireEvent.click(heroMic, { detail: 1 });
      expect(voiceFixture.toggle).toHaveBeenCalledTimes(toggleCalls);

      // Entering recording from an empty draft keeps the exact same DOM button node (preserving pointer capture) in dock mode with settled/partial mirror contrast & breathing cursor.
      let liveInput = '';
      const onVoiceDraftReplace = vi.fn((nextText: string) => {
        liveInput = nextText;
      });
      rerender(<ChatComposer {...props} input={liveInput} hasInput={false} onVoiceDraftReplace={onVoiceDraftReplace} />);
      voiceFixture.state = 'recording';
      voiceFixture.text = '已定稿前半句，正在说后半句';
      voiceFixture.finalText = '已定稿前半句，';
      voiceFixture.partialText = '正在说后半句';
      rerender(
        <ChatComposer
          {...props}
          input={liveInput}
          hasInput={false}
          onVoiceDraftReplace={onVoiceDraftReplace}
          tokenBudget={{ usedTokens: 383_000, contextWindow: 500_000 }}
        />,
      );
      rerender(
        <ChatComposer
          {...props}
          input={liveInput}
          hasInput={true}
          onVoiceDraftReplace={onVoiceDraftReplace}
          tokenBudget={{ usedTokens: 383_000, contextWindow: 500_000 }}
        />,
      );
      const dockSendBtn = screen.getByRole('button', { name: /voice\.stopRecording/ });
      expect(dockSendBtn).toBe(heroMic);
      expect(dockSendBtn.getAttribute('data-voice-mode')).toBe('dock');
      expect(container.querySelector('.voice-dock-row')?.className).toContain('select-none');
      expect(container.querySelector('.voice-dock-timer')?.className).toContain('select-none');
      expect(container.querySelector('.voice-dictated-final')?.textContent).toBe('已定稿前半句，');
      expect(container.querySelector('.voice-dictated-partial')?.textContent).toBe('正在说后半句');
      expect(container.querySelector('.voice-stream-cursor-dot')).not.toBeNull();
      // Context usage line hides while the recording dock owns the footer.
      expect(screen.queryByText(/383K/)).toBeNull();

      // Settling cleanly on empty origin draft renders a brief upward send exit ghost even across the parent draft-clear render.
      voiceFixture.state = 'idle';
      voiceFixture.text = '';
      voiceFixture.finalText = '';
      voiceFixture.partialText = '';
      rerender(<ChatComposer {...props} input={liveInput} hasInput={true} onVoiceDraftReplace={onVoiceDraftReplace} providerLabel="settled-send-1" />);
      rerender(<ChatComposer {...props} input={liveInput} hasInput={false} onVoiceDraftReplace={onVoiceDraftReplace} providerLabel="settled-send-2" />);
      expect(container.querySelector('[data-voice-exit="send"]')?.textContent).toBe('已定稿前半句，正在说后半句');
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(container.querySelector('[data-voice-exit]')).toBeNull();

      // Empty recording settles with soft shake and floating above-button tip (zero footer layout shift), auto-dismissing without a red error alert.
      voiceFixture.error = 'empty';
      rerender(<ChatComposer {...props} input="" hasInput={false} providerLabel="empty-check" />);
      expect(screen.queryByRole('alert')).toBeNull();
      const emptyVoiceBtn = screen.getByRole('button', { name: /voice\.startHint/ });
      expect(emptyVoiceBtn.getAttribute('data-voice-shake')).toBe('true');
      const emptyPill = container.querySelector('.voice-empty-pill');
      expect(emptyPill).not.toBeNull();
      expect(emptyPill?.getAttribute('role')).toBe('status');
      expect(emptyPill?.querySelector('.voice-empty-pill-caret')).not.toBeNull();
      // Floating tip lives inside the voice button's own relative anchor wrapper rather than pushing footer siblings aside.
      expect(emptyPill?.parentElement).toBe(emptyVoiceBtn.parentElement);
      expect(emptyPill?.parentElement?.className).toContain('relative');
      act(() => {
        vi.advanceTimersByTime(1850);
      });
      expect(voiceFixture.dismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps streaming cursor mounted without frame tearing and syncs multiline mirror scrollTop in the same layout commit', () => {
    let liveInput = '原草稿第一行';
    const onVoiceDraftReplace = vi.fn((nextText: string) => {
      liveInput = nextText;
    });
    const onTextareaScrollSync = vi.fn((target: HTMLTextAreaElement) => {
      if (props.inputHighlightRef.current) {
        props.inputHighlightRef.current.scrollTop = target.scrollTop;
      }
    });

    const { container, props, rerender } = renderComposer({
      input: liveInput,
      hasInput: true,
      onVoiceDraftReplace,
      onTextareaScrollSync,
    });

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 168 });
    Object.defineProperty(textarea, 'clientHeight', { configurable: true, get: () => 88 });

    voiceFixture.state = 'recording';
    voiceFixture.text = '第一句定稿。正在说第二句';
    voiceFixture.finalText = '第一句定稿。';
    voiceFixture.partialText = '正在说第二句';

    // First render with fresh voice.text BEFORE parent feeds updated `input` back:
    // mirror contrast and cursor must already be synced without a single torn frame.
    rerender(
      <ChatComposer
        {...props}
        input="原草稿第一行"
        hasInput={true}
        providerLabel="rec-1"
        onVoiceDraftReplace={onVoiceDraftReplace}
        onTextareaScrollSync={onTextareaScrollSync}
      />,
    );
    expect(liveInput).toBe('原草稿第一行\n第一句定稿。正在说第二句');
    const firstCursor = container.querySelector('.voice-stream-cursor');
    expect(firstCursor).not.toBeNull();
    expect(container.querySelector('.voice-dictated-final')?.textContent).toBe('第一句定稿。');
    expect(container.querySelector('.voice-dictated-partial')?.textContent).toBe('正在说第二句');
    expect(container.querySelector('form')?.className).toContain('voice-composer-active');

    // Parent passes updated `input` and subsequent partial arrives: cursor DOM node stays identical (zero unmount/remount flicker)
    // and highlight mirror scrollTop matches textarea scrollTop synchronously.
    rerender(
      <ChatComposer
        {...props}
        input={liveInput}
        hasInput={true}
        providerLabel="rec-2"
        onVoiceDraftReplace={onVoiceDraftReplace}
        onTextareaScrollSync={onTextareaScrollSync}
      />,
    );
    voiceFixture.text = '第一句定稿。正在说第二句更长的内容跨越多行';
    voiceFixture.partialText = '正在说第二句更长的内容跨越多行';
    rerender(
      <ChatComposer
        {...props}
        input={liveInput}
        hasInput={true}
        providerLabel="rec-3"
        onVoiceDraftReplace={onVoiceDraftReplace}
        onTextareaScrollSync={onTextareaScrollSync}
      />,
    );
    rerender(
      <ChatComposer
        {...props}
        input={liveInput}
        hasInput={true}
        providerLabel="rec-4"
        onVoiceDraftReplace={onVoiceDraftReplace}
        onTextareaScrollSync={onTextareaScrollSync}
      />,
    );
    expect(container.querySelector('.voice-stream-cursor')).toBe(firstCursor);
    expect(container.querySelector('.voice-dictated-partial')?.textContent).toBe('正在说第二句更长的内容跨越多行');
    expect(textarea.scrollTop).toBe(168);
    expect(props.inputHighlightRef.current?.scrollTop).toBe(168);
  });
});

describe('Voice locale coverage for common error codes and hints', () => {
  const requiredErrorCodes = [
    'mic_not_ready',
    'interrupted',
    'denied',
    'denied_ios_pwa',
    'microphone_unavailable',
    'microphone_not_found',
    'microphone',
    'audio_context_failed',
    'empty',
    'draft_invalid',
    'draft_too_long',
    'command_not_supported',
    'message_too_long',
    'session_busy',
    'unanswered_questions',
    'target_changed',
    'provider_retired',
    'target_rejected',
    'connect_timeout',
    'connection',
    'audio_timeout',
    'audio_idle',
    'flush_timeout',
    'prebuffer_overload',
    'socket_overload',
    'audio_overload',
    'attachments_not_ready',
    'session',
    'ticket',
    'authorization_expired',
    'refresh',
    'voice_busy',
    'recognizer_unavailable',
    'recognizer_failed',
    'recognizer_finish_failed',
    'not_ready',
    'uncertain',
  ];

  test.each([
    ['en', enChat],
    ['zh-CN', zhCNChat],
    ['zh-TW', zhTWChat],
  ])('%s ships voice hints and localized actionable error messages', (_locale, bundle) => {
    const voice = (bundle as Record<string, Record<string, unknown>>).voice;
    assert.ok(voice, 'missing voice namespace');
    expect(typeof voice.tapHint).toBe('string');
    expect(typeof voice.timeLimitWarning).toBe('string');
    expect(typeof voice.checkingStatus).toBe('string');
    expect(typeof voice.retryPermission).toBe('string');
    expect(typeof voice.reloadPage).toBe('string');
    const errors = voice.errors as Record<string, unknown> | undefined;
    assert.ok(errors, 'missing voice.errors map');
    for (const code of requiredErrorCodes) {
      expect(typeof errors[code], `missing voice.errors.${code}`).toBe('string');
      expect((errors[code] as string).trim().length, `empty voice.errors.${code}`).toBeGreaterThan(0);
    }
  });
});

describe('ChatComposer voice denied recovery actions', () => {
  test('shows native click retry and page reload buttons only for denied errors and respects disabled state', () => {
    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    try {
      voiceFixture.state = 'idle';
      voiceFixture.error = 'denied';
      const { props, rerender } = renderComposer();

      const retryButton = screen.getByRole('button', { name: 'voice.retryPermission' }) as HTMLButtonElement;
      const reloadButton = screen.getByRole('button', { name: 'voice.reloadPage' }) as HTMLButtonElement;
      expect(retryButton.disabled).toBe(false);

      fireEvent.click(retryButton);
      expect(voiceFixture.start).toHaveBeenCalledWith('retry');

      fireEvent.click(reloadButton);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // While composer input is blocked/loading, retry is disabled while reload and dismiss stay available.
      rerender(<ChatComposer {...props} isLoading={true} />);
      expect((screen.getByRole('button', { name: 'voice.retryPermission' }) as HTMLButtonElement).disabled).toBe(true);

      // Non-denied errors do not render permission retry or reload actions.
      voiceFixture.error = 'connection';
      rerender(<ChatComposer {...props} isLoading={false} placeholder="rerender" />);
      expect(screen.queryByRole('button', { name: 'voice.retryPermission' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'voice.reloadPage' })).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  test('uses iOS PWA reopen guidance and hides ineffective page reload in iOS standalone mode', () => {
    const originalUserAgent = navigator.userAgent;
    const hadStandalone = Object.prototype.hasOwnProperty.call(navigator, 'standalone');
    const originalStandalone = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    });
    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      value: true,
    });

    try {
      voiceFixture.state = 'idle';
      voiceFixture.error = 'denied';
      renderComposer();

      expect(screen.getByRole('alert').textContent).toBe('voice.errors.denied_ios_pwa');
      expect(screen.getByRole('button', { name: 'voice.retryPermission' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'voice.reloadPage' })).toBeNull();
      expect(screen.getByRole('button', { name: 'voice.dismiss' })).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: originalUserAgent,
      });
      if (hadStandalone && originalStandalone) {
        Object.defineProperty(navigator, 'standalone', originalStandalone);
      } else {
        Reflect.deleteProperty(navigator, 'standalone');
      }
    }
  });
});
