import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import ChatInterface from '@/modules/chat/ChatInterface';
import type { ChatInterfaceProps } from '@/shared/types';

import { initI18n } from '@/modules/i18n';

await initI18n();
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: () => <textarea /> }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => <div>history</div> }));
vi.mock('@/modules/chat/transcript/ProviderSelectionEmptyState', () => ({ default: () => <div>providers</div> }));
vi.mock('@/modules/bots', () => ({ useBotDetail: () => ({ bot: null }) }));
const { socket } = vi.hoisted(() => ({ socket: { subscribe: () => () => {}, isConnected: true } }));
vi.mock('@/shared/context/WebSocketContext', () => ({ useWebSocket: () => socket }));
const { authState } = vi.hoisted(() => ({ authState: { user: { id: 'synthetic' } } }));
vi.mock('@/modules/auth', () => ({ useAuth: () => authState }));
vi.mock('@/modules/scheduled-jobs', () => ({ useScheduledJobs: () => ({ createJob: () => {} }) }));
vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({ useScheduledMessages: () => ({ scheduledMessages: [], refreshScheduledMessages: () => {} }) }));
vi.mock('@/modules/provider-auth', () => {
  const result = { providerAuthStatus: {}, refreshProviderAuthStatuses: async () => {} };
  return { useProviderAuthStatus: () => result };
});

afterEach(() => vi.unstubAllGlobals());

const props: ChatInterfaceProps = {
  isActive: true,
  selectedProject: { projectId: 'fixture', name: 'fixture', displayName: 'Fixture', fullPath: '/tmp/fixture' },
  selectedSession: { id: 'archived-cursor', provider: 'cursor' },
  routeSessionId: 'archived-cursor',
  ws: null,
  sendMessage: vi.fn(),
};

test('direct navigation to Cursor history is read-only even before data arrives and reports an unreadable source', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    requests.push(path);
    if (path.includes('/messages') && path.includes('archived-cursor')) {
      return Response.json({ success: false, error: { code: 'CURSOR_HISTORY_UNAVAILABLE', message: 'history unavailable' } }, { status: 422 });
    }
    return Response.json({ success: true, data: { providers: [], models: { DEFAULT: 'default', OPTIONS: [] } } });
  }));
  render(<ChatInterface {...props} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/historyUnavailable|transcript|历史文件/i));
  expect(screen.getByRole('status').textContent).toMatch(/retired.history|read-only|仅供查看/i);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(requests.some((path) => path.includes('/providers/cursor/'))).toBe(false);
  expect(props.sendMessage).not.toHaveBeenCalled();
});
