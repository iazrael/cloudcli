import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';
import { readDraftText, resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';

/**
 * A `/session/<id>` URL names a conversation. Between the navigation and the
 * moment that id resolves into `selectedSession` there is a window where the
 * composer has no session — and that window used to be read as "brand-new
 * chat": the first send allocated a *second* session and sent the message into
 * it, so the conversation on screen stayed untouched and one task ended up
 * split across two sessions.
 *
 * The route id is passed down for exactly this: while it is set and unresolved,
 * sending is refused and the text stays in the composer, already sitting in the
 * route's own draft scope for when the route binds.
 *
 * Ported to this fork's composer: no send menu (side questions enter through
 * `/btw` and Alt+Enter only), and the draft scope already follows
 * `routeSessionId ?? sessionKey ?? project:<id>`, so binding a route whose id
 * equals the current scope keeps the composer untouched.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const ROUTE_SESSION = 'route-session-1';

let fetchMock: ReturnType<typeof vi.fn>;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type RenderArgs = {
  session: ProjectSession | null;
  routeSessionId?: string | null;
  isLoading?: boolean;
  supportsSideQuestions?: boolean;
};

const renderComposer = (initial: RenderArgs) => {
  const sent: Array<{ type: string; sessionId?: string; content?: string; question?: string }> = [];
  const messages: Array<{ type: string; content: unknown }> = [];
  const view = renderHook(({ session, routeSessionId, isLoading, supportsSideQuestions }: RenderArgs) =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: session,
      currentSessionId: session?.id ?? null,
      routeSessionId,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: isLoading ?? false,
      canAbortSession: false,
      tokenBudget: null,
      supportsSideQuestions: supportsSideQuestions ?? true,
      isConnected: true,
      stickToBottomAfterSend: () => undefined,
      sendMessage: (message) => { sent.push(message as { type: string }); },
      addMessage: (message) => { messages.push(message as { type: string; content: unknown }); },
      setPendingPermissionRequests: () => undefined,
    }),
  { initialProps: initial });
  return {
    view,
    messages,
    sent,
    chatSends: () => sent.filter((message) => message.type === 'chat.send'),
    sideQuestions: () => sent.filter((message) => message.type === 'chat.side_question'),
  };
};

beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse([]));
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
  resetChatDrafts();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetChatDrafts();
});

test('the routed draft stays current while the view is still bound to another session', async () => {
  writeDraftText('previous-session', 'draft for A');
  writeDraftText(ROUTE_SESSION, 'older draft for B');
  const { view } = renderComposer({ session: { id: 'previous-session' } as ProjectSession, routeSessionId: ROUTE_SESSION });
  await act(async () => { view.result.current.setInput('new draft for B'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await act(async () => { view.rerender({ session: { id: ROUTE_SESSION } as ProjectSession, routeSessionId: ROUTE_SESSION }); });
  assert.equal(view.result.current.input, 'new draft for B');
  assert.equal(readDraftText('previous-session'), 'draft for A');
});

test('sending while the route names an unresolved session allocates nothing and keeps the text', async () => {
  const { view, messages, chatSends } = renderComposer({
    session: null,
    routeSessionId: ROUTE_SESSION,
  });
  await act(async () => { view.result.current.setInput('hello'); });

  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  const creates = fetchMock.mock.calls.filter(([url, init]) =>
    String(url) === '/api/providers/sessions' && (init as RequestInit | undefined)?.method === 'POST');
  assert.equal(creates.length, 0, 'no second session may be created');
  assert.equal(chatSends().length, 0);
  assert.equal(view.result.current.input, 'hello', 'the text stays for the retry');
  assert.ok(
    messages.some((message) => message.type === 'error'),
    'the refusal is explained instead of failing silently',
  );
});

test('sending is refused while the view still holds a different session than the route names', async () => {
  // The user navigated to another conversation and its details request has not
  // landed: the previous conversation is still the bound one. Sending here
  // delivered the message into that previous conversation, not the one the URL
  // names — a task filed into the wrong chat.
  const { view, messages, chatSends } = renderComposer({
    session: { id: 'previous-session' } as ProjectSession,
    routeSessionId: ROUTE_SESSION,
  });
  await act(async () => { view.result.current.setInput('hello'); });

  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.equal(chatSends().length, 0, 'nothing may be delivered into the previous conversation');
  assert.equal(view.result.current.input, 'hello', 'the text stays for the retry');
  assert.ok(messages.some((message) => message.type === 'error'));
});

test('a running turn does not take a message meant for the routed conversation', async () => {
  // The view still holds the previous conversation while the route names the
  // next one. With a turn running, a send would be steered into (or queued for)
  // the previous conversation before any route check ran — the wrong-chat
  // outcome again, just through the queue/steer path.
  const { view, messages, sent } = renderComposer({
    session: { id: 'previous-session' } as ProjectSession,
    routeSessionId: ROUTE_SESSION,
    isLoading: true,
  });
  await act(async () => { view.result.current.setInput('hello'); });

  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.deepEqual(sent, [], 'nothing is steered or queued into the previous conversation');
  assert.equal(view.result.current.input, 'hello');
  assert.ok(messages.some((message) => message.type === 'error'));
});

test('a chat whose route names the bound session still sends normally', async () => {
  const { view, chatSends } = renderComposer({
    session: { id: ROUTE_SESSION } as ProjectSession,
    routeSessionId: ROUTE_SESSION,
  });
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [[ROUTE_SESSION, 'hello']],
  );
});

test('once the route session resolves, sending goes to that session', async () => {
  const { view, chatSends } = renderComposer({
    session: null,
    routeSessionId: ROUTE_SESSION,
  });
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  assert.equal(chatSends().length, 0);

  // The details request lands: the route id is now bound to a session. The
  // scope was the route id all along, so the refused text is already there —
  // retyping it here would hide a refusal that ate the user's draft.
  await act(async () => {
    view.rerender({ session: { id: ROUTE_SESSION } as ProjectSession, routeSessionId: ROUTE_SESSION });
  });
  assert.equal(view.result.current.input, 'hello', 'the refused draft follows the session it was meant for');
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.deepEqual(chatSends().map((message) => [message.sessionId, message.content]), [[ROUTE_SESSION, 'hello']]);
});

test('side-question submissions (/btw, Alt+Enter) refuse a mismatched route without clearing text', async () => {
  const { view, messages, sideQuestions } = renderComposer({
    session: { id: 'previous-session' } as ProjectSession,
    routeSessionId: ROUTE_SESSION,
  });

  // 1. /btw command while the bound session differs from the route.
  await act(async () => { view.result.current.setInput('/btw explain this'); });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  assert.equal(sideQuestions().length, 0, '/btw must not hit the previous session');
  assert.equal(view.result.current.input, '/btw explain this');

  // 2. Option/Alt+Enter shortcut.
  await act(async () => {
    view.result.current.handleKeyDown({
      key: 'Enter',
      altKey: true,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      preventDefault: () => undefined,
      nativeEvent: { isComposing: false },
    } as unknown as Parameters<typeof view.result.current.handleKeyDown>[0]);
  });
  assert.equal(sideQuestions().length, 0, 'Alt+Enter must not hit the previous session');
  assert.equal(view.result.current.input, '/btw explain this');
  assert.equal(messages.filter((message) => message.type === 'error').length, 2);

  // Matching route sends the side question normally.
  await act(async () => {
    view.rerender({ session: { id: ROUTE_SESSION } as ProjectSession, routeSessionId: ROUTE_SESSION });
  });
  await act(async () => {
    view.result.current.setInput('/btw explain on target');
  });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  assert.deepEqual(
    sideQuestions().map((message) => [message.sessionId, message.question]),
    [[ROUTE_SESSION, 'explain on target']],
  );
});

test("a custom command's answer landing after the route switched leaves the new chat alone", async () => {
  const pending = { resolve: (_response: Response) => undefined } as { resolve: (response: Response) => void };
  const gate = new Promise<Response>((resolve) => { pending.resolve = resolve; });
  fetchMock.mockImplementation(async (url: RequestInfo | URL) => {
    const u = String(url);
    if (u === '/api/commands/execute') return gate;
    // The composer needs /expand to exist as a custom command for the submit
    // to take the command path at all.
    if (u === '/api/commands/list') {
      return jsonResponse({ custom: [{ name: '/expand', description: 'Expand', namespace: 'claude', metadata: { type: 'custom' } }] });
    }
    return jsonResponse([]);
  });

  const { view, chatSends } = renderComposer({ session: { id: 'A' } as ProjectSession, routeSessionId: 'A' });
  await act(async () => { view.result.current.setInput('/expand'); });
  let executing!: Promise<boolean>;
  await act(async () => { executing = view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });

  // 服务器还在跑命令，用户已经带着路由切到 B（B 也已绑定）。
  await act(async () => { view.rerender({ session: { id: 'B' } as ProjectSession, routeSessionId: 'B' }); });
  await act(async () => {
    pending.resolve(jsonResponse({ type: 'custom', content: 'expanded body' }));
    await executing;
  });

  // 命令体留给 A 的草稿（A 上没动过）；B 的输入框和草稿不被触碰，也不自动提交。
  assert.equal(readDraftText('A'), 'expanded body');
  assert.equal(readDraftText('B'), '');
  assert.equal(view.result.current.input, '');
  assert.equal(chatSends().length, 0);
});
