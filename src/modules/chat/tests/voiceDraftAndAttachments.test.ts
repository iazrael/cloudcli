import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText, resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

const PROJECT: Project = { projectId: 'project-voice', displayName: 'Voice Project', fullPath: '/tmp/voice-project' };

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function renderComposerHook(initialSession: ProjectSession | null) {
  return renderHook(
    ({ session }: { session: ProjectSession | null }) =>
      useChatComposerState({
        selectedProject: PROJECT,
        selectedSession: session,
        currentSessionId: session?.id ?? null,
        provider: 'claude',
        permissionMode: 'default',
        cyclePermissionMode: () => undefined,
        resolvePermissionModeForProvider: () => 'default' as PermissionMode,
        currentProviderModel: 'test-model',
        currentProviderEffort: 'medium',
        isLoading: false,
        canAbortSession: false,
        tokenBudget: null,
        sendMessage: () => undefined,
        onSessionEstablished: () => undefined,
        stickToBottomAfterSend: () => undefined,
        addMessage: () => undefined,
        setPendingPermissionRequests: () => undefined,
        isConnected: true,
      }),
    { initialProps: { session: initialSession } },
  );
}

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === '/api/providers/sessions' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ success: true, data: { sessionId: 'session-created-1', sessionName: 'Voice' } }, 201),
        );
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    }),
  );
});

afterEach(() => {
  resetChatDrafts();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useChatComposerState voice draft & attachment recovery', () => {
  test('setTransientInput updates displayed text without overwriting persisted draft (reload restores original)', () => {
    const session: ProjectSession = { id: 'session-1', summary: 'Chat 1' };
    writeDraftText('session-1', 'original draft');

    const { result } = renderComposerHook(session);
    expect(result.current.input).toBe('original draft');

    act(() => {
      result.current.setTransientInput('original draft\nlive dictation');
    });

    expect(result.current.input).toBe('original draft\nlive dictation');
    // Persisted draft must still hold only the original text (no transient subtitles).
    expect(readDraftText('session-1')).toBe('original draft');
  });

  test('prepareVoiceTarget migrates only persisted original draft when allocating a new session', async () => {
    writeDraftText('project:project-voice', 'project original');
    const { result } = renderComposerHook(null);

    act(() => {
      result.current.setTransientInput('project original\ntransient subtitle');
    });

    const bound = vi.fn();
    await act(async () => {
      const target = await result.current.prepareVoiceTarget(new AbortController().signal, bound);
      expect(target.sessionId).toBe('session-created-1');
    });

    expect(readDraftText('session-created-1')).toBe('project original');
    expect(readDraftText('project:project-voice')).toBe('');
  });

  test('delayed onVoiceAccepted after switching sessions removes only sent attachments and keeps newer ones', async () => {
    const session1: ProjectSession = { id: 'session-1', summary: 'Chat 1' };
    const session2: ProjectSession = { id: 'session-2', summary: 'Chat 2' };
    const { result, rerender } = renderComposerHook(session1);

    const fileA = new File(['a'], 'sent.txt', { type: 'text/plain' });
    const fileB = new File(['b'], 'added-later.txt', { type: 'text/plain' });

    act(() => {
      result.current.attachmentQueue.restore('session-1', [
        { file: fileA, uploaded: { path: '/tmp/sent.txt', name: 'sent.txt', mimeType: 'text/plain' } },
      ]);
    });
    expect(result.current.attachmentQueue.getItems('session-1')).toHaveLength(1);

    await act(async () => {
      const target = await result.current.prepareVoiceTarget(new AbortController().signal, () => undefined);
      expect(target.attachmentIds).toHaveLength(1);
    });

    // Switch away to session-2, then switch back to session-1 and add a new attachment.
    rerender({ session: session2 });
    rerender({ session: session1 });
    act(() => {
      result.current.attachmentQueue.restore('session-1', [
        { file: fileB, uploaded: { path: '/tmp/added-later.txt', name: 'added-later.txt', mimeType: 'text/plain' } },
      ]);
    });
    expect(result.current.attachmentQueue.getItems('session-1').map((item) => item.file.name)).toEqual([
      'added-later.txt',
      'sent.txt',
    ]);

    // Delayed acceptance receipt arrives without attachmentIds (recovered from localStorage receipt).
    act(() => {
      result.current.consumeAcceptedVoiceAttachments('session-1');
    });

    // Only sent.txt is removed; added-later.txt survives untouched.
    expect(result.current.attachmentQueue.getItems('session-1').map((item) => item.file.name)).toEqual([
      'added-later.txt',
    ]);
  });

  test('clearPendingVoiceAttachments prevents stale removal after cancel or failure', async () => {
    const session1: ProjectSession = { id: 'session-1', summary: 'Chat 1' };
    const { result } = renderComposerHook(session1);
    const fileA = new File(['a'], 'keep.txt', { type: 'text/plain' });

    act(() => {
      result.current.attachmentQueue.restore('session-1', [
        { file: fileA, uploaded: { path: '/tmp/keep.txt', name: 'keep.txt', mimeType: 'text/plain' } },
      ]);
    });

    await act(async () => {
      await result.current.prepareVoiceTarget(new AbortController().signal, () => undefined);
    });

    act(() => {
      result.current.clearPendingVoiceAttachments('session-1');
      result.current.consumeAcceptedVoiceAttachments('session-1');
    });

    expect(result.current.attachmentQueue.getItems('session-1').map((item) => item.file.name)).toEqual(['keep.txt']);
  });

  test('ensureSessionForComposer reuses existing session without calling createSession', async () => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    const session: ProjectSession = { id: 'session-existing', summary: 'Existing' };
    const { result } = renderComposerHook(session);

    await act(async () => {
      const ensured = await result.current.ensureSessionForComposer({ initialMessage: 'hello later' });
      expect(ensured).toEqual({ sessionId: 'session-existing', created: false });
    });

    const createCalls = fetchSpy.mock.calls.filter(
      ([url, init]) => String(url) === '/api/providers/sessions' && init?.method === 'POST',
    );
    expect(createCalls).toHaveLength(0);
  });

  test('ensureSessionForComposer allocates a session with initialMessage and migrates draft', async () => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    writeDraftText('project:project-voice', 'scheduled prompt');
    const { result } = renderComposerHook(null);

    await act(async () => {
      const ensured = await result.current.ensureSessionForComposer({ initialMessage: 'scheduled prompt' });
      expect(ensured).toEqual({ sessionId: 'session-created-1', created: true });
    });

    const createCall = fetchSpy.mock.calls.find(([url]) => String(url) === '/api/providers/sessions');
    expect(createCall).toBeTruthy();
    const requestBody = JSON.parse(String(createCall?.[1]?.body));
    expect(requestBody.initialMessage).toBe('scheduled prompt');
    expect(readDraftText('session-created-1')).toBe('scheduled prompt');
    expect(readDraftText('project:project-voice')).toBe('');
  });

  test('ensureSessionForComposer rejects when session creation fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(jsonResponse({ error: 'boom' }, 500))),
    );
    const { result } = renderComposerHook(null);

    await act(async () => {
      await expect(
        result.current.ensureSessionForComposer({ initialMessage: 'scheduled prompt' }),
      ).rejects.toThrow('Failed to create session');
    });
  });

  test('ensureSessionForComposer migrates attachments so clearing scheduled text preserves attachments', async () => {
    writeDraftText('project:project-voice', 'scheduled with file');
    const { result } = renderComposerHook(null);

    await act(async () => {
      result.current.attachmentQueue.restore('project:project-voice', [
        {
          file: new File(['img'], 'photo.png', { type: 'image/png' }),
          uploaded: { path: '/tmp/photo.png', name: 'photo.png', mimeType: 'image/png' },
        },
      ]);
    });

    await act(async () => {
      const ensured = await result.current.ensureSessionForComposer({ initialMessage: 'scheduled with file' });
      expect(ensured).toEqual({ sessionId: 'session-created-1', created: true });
    });

    // Clearing the scheduled text in the created session must not remove its migrated attachments.
    writeDraftText('session-created-1', '');
    expect(readDraftText('session-created-1')).toBe('');
    expect(result.current.attachmentQueue.getItems('session-created-1').map((item) => item.file.name)).toEqual(['photo.png']);
  });
});
