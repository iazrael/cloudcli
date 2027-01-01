import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { LLMProvider, PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

vi.mock('@/modules/project-workspace', () => ({ useOptionalProjectActions: () => null }));

type Decision = { ids: string | string[]; decision: Record<string, unknown> };

const renderBanner = (
  provider: LLMProvider,
  providerLabel: string,
  requests: PendingPermissionRequest[],
) => {
  const decisions: Decision[] = [];
  const view = render(
    <PermissionRequestsBanner
      provider={provider}
      providerLabel={providerLabel}
      pendingPermissionRequests={requests}
      handlePermissionDecision={(ids, decision) => decisions.push({ ids, decision })}
      handleGrantToolPermission={() => ({ success: true })}
    />,
  );
  return { decisions, unmount: view.unmount };
};

const baseRequest: PendingPermissionRequest = {
  requestId: 'req-1',
  toolName: 'Bash',
  input: { command: 'rm -rf build' },
  context: {},
  sessionId: 'app-1',
  receivedAt: new Date('2026-12-28T00:00:00Z'),
};

const REASON_FIELD = 'Tell Claude what to do instead (optional)';

describe('denying a tool with a reason', () => {
  it('sends trimmed reason on Deny and plain denial when empty', () => {
    const { decisions } = renderBanner('claude', 'Claude', [baseRequest]);

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(decisions[0]).toEqual({ ids: 'req-1', decision: { allow: false, message: 'User denied tool use' } });

    fireEvent.change(screen.getByLabelText(REASON_FIELD), {
      target: { value: '  run npm run clean instead  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(decisions[1]).toEqual({
      ids: 'req-1',
      decision: {
        allow: false,
        message: 'User denied tool use and said: run npm run clean instead',
      },
    });
  });

  it('denies on Enter only when non-empty and not confirming an IME candidate', () => {
    const now = vi.spyOn(performance, 'now');
    try {
      const { decisions } = renderBanner('claude', 'Claude', [baseRequest]);
      const field = screen.getByLabelText(REASON_FIELD);

      fireEvent.keyDown(field, { key: 'Enter' });
      expect(decisions).toEqual([]);

      fireEvent.change(field, { target: { value: 'ステージングを使って' } });
      now.mockReturnValue(1_000);
      fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
      expect(decisions).toEqual([]);

      fireEvent.compositionEnd(field);
      now.mockReturnValue(1_002);
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(decisions).toEqual([]);

      now.mockReturnValue(1_400);
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(decisions.map((entry) => entry.decision.message)).toEqual([
        'User denied tool use and said: ステージングを使って',
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('does not attach deny reason on Allow and isolates state per card', () => {
    const { decisions } = renderBanner('claude', 'Claude', [
      baseRequest,
      { ...baseRequest, requestId: 'req-2', toolName: 'WebSearch' },
    ]);
    const [first] = screen.getAllByLabelText(REASON_FIELD);

    fireEvent.change(first, { target: { value: 'only for card 1' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Allow once' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Deny' })[1]);

    expect(decisions).toEqual([
      { ids: 'req-1', decision: { allow: true } },
      { ids: 'req-2', decision: { allow: false, message: 'User denied tool use' } },
    ]);
  });

  it('shows the reason field only for providers that forward denial messages', () => {
    for (const [provider, label] of [['opencode', 'OpenCode'], ['zcode', 'ZCode']] as const) {
      const view = render(
        <PermissionRequestsBanner
          provider={provider}
          providerLabel={label}
          pendingPermissionRequests={[baseRequest]}
          handlePermissionDecision={vi.fn()}
          handleGrantToolPermission={vi.fn()}
        />,
      );
      expect(screen.getByLabelText(`Tell ${label} what to do instead (optional)`)).toBeTruthy();
      view.unmount();
    }

    for (const [provider, label] of [['codex', 'Codex'], ['antigravity', 'Antigravity']] as const) {
      const { decisions, unmount } = renderBanner(provider, label, [baseRequest]);
      expect(screen.queryByRole('textbox')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
      expect(decisions).toEqual([{ ids: 'req-1', decision: { allow: false, message: 'User denied tool use' } }]);
      unmount();
    }
  });
});
