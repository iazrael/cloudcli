import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { initI18n } from '@/modules/i18n';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import type { ProviderAuthStatus } from '@/shared/types';

// Copy assertions need real translations; bundles load per language (see docs/archive/侧栏-Git-插件-PWA与移动端_2026-12-25.md).
await initI18n();

// Issue #568: Claude Code prefers ANTHROPIC_API_KEY over the `claude /login`
// subscription without saying so. The account panel has to make the bypass
// visible — and only when the server says a valid login really is bypassed.

const NOTICE = 'provider-auth-subscription-override';
const NOTICE_TOGGLE = 'provider-auth-subscription-override-toggle';

// The panel's CLI version row (#1529) asks the server for the CLI status; it
// is not what these tests are about, so that request just never answers.
const accountDetails = vi.hoisted(() => vi.fn(async () => Response.json({ data: {} })));
vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    api: { providers: { accountDetails, cliStatus: () => new Promise<Response>(() => {}) } },
  };
});

const apiKeyStatus = (overrides: Partial<ProviderAuthStatus> = {}): ProviderAuthStatus => ({
  installed: true,
        loginCommand: null,
        authenticated: true,
  email: 'API Key Auth',
  method: 'api_key',
  error: null,
  loading: false,
  ...overrides,
});

const renderClaudeAccount = (authStatus: ProviderAuthStatus) =>
  render(<AccountContent agent="claude" authStatus={authStatus} onLogin={() => {}} />);

describe('AccountContent subscription override notice', () => {
  it('collapses the override explanation behind a help button and expands/collapses on click (process env)', () => {
    renderClaudeAccount(apiKeyStatus({
      subscriptionOverride: {
        variable: 'ANTHROPIC_API_KEY',
        source: 'process_env',
        subscriptionEmail: 'someone@example.com',
      },
    }));

    expect(screen.getByText('API key')).toBeTruthy();
    expect(screen.queryByText(/Logged in as/)).toBeNull();
    expect(screen.queryByTestId(NOTICE)).toBeNull();

    const toggle = screen.getByTestId(NOTICE_TOGGLE);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const notice = screen.getByTestId(NOTICE);
    expect(notice.getAttribute('role')).toBe('note');
    expect(notice.textContent).toContain('Your subscription login is not being used');
    expect(notice.textContent).toContain('ANTHROPIC_API_KEY is set in the server environment');
    expect(notice.textContent).toContain('(someone@example.com)');
    expect(notice.textContent).toContain('unset ANTHROPIC_API_KEY');
    expect(notice.textContent).toContain('restart the server');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it('shows config-file wording and points at ~/.claude/settings.json when expanded', () => {
    renderClaudeAccount(apiKeyStatus({
      email: 'Configured via settings.json',
      subscriptionOverride: {
        variable: 'ANTHROPIC_AUTH_TOKEN',
        source: 'settings_file',
        subscriptionEmail: null,
      },
    }));

    expect(screen.getByText('Config file (~/.claude/settings.json)')).toBeTruthy();
    expect(screen.queryByText(/Logged in as/)).toBeNull();
    expect(screen.queryByTestId(NOTICE)).toBeNull();

    fireEvent.click(screen.getByTestId(NOTICE_TOGGLE));
    const text = screen.getByTestId(NOTICE).textContent ?? '';
    expect(text).toContain('ANTHROPIC_AUTH_TOKEN is set in ~/.claude/settings.json');
    expect(text).toContain('remove ANTHROPIC_AUTH_TOKEN from the "env" block of ~/.claude/settings.json');
    expect(text).not.toContain('restart the server');
    expect(text).not.toContain('(');
  });

  it('labels non-login auth methods without "Logged in as" and hides the help toggle when no override exists', () => {
    const { rerender } = renderClaudeAccount(apiKeyStatus({ email: 'Configured via settings.json' }));
    expect(screen.queryByTestId(NOTICE_TOGGLE)).toBeNull();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(screen.getByText('Config file (~/.claude/settings.json)')).toBeTruthy();

    rerender(<AccountContent agent="claude" authStatus={apiKeyStatus({ email: 'Auth Token' })} onLogin={() => {}} />);
    expect(screen.getByText('Auth token (environment)')).toBeTruthy();

    rerender(<AccountContent agent="claude" authStatus={apiKeyStatus({ email: 'OAuth Token (long-lived)', method: 'environment' })} onLogin={() => {}} />);
    expect(screen.getByText('Environment token')).toBeTruthy();
  });

  it('shows nothing extra for a plain subscription login', () => {
    renderClaudeAccount(apiKeyStatus({ email: 'someone@example.com', method: 'credentials_file' }));

    expect(screen.queryByTestId(NOTICE_TOGGLE)).toBeNull();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(screen.getByText('Logged in as someone@example.com')).toBeTruthy();
  });

  it('holds the toggle back while the status is still being checked', () => {
    renderClaudeAccount(apiKeyStatus({
      loading: true,
      subscriptionOverride: { variable: 'ANTHROPIC_API_KEY', source: 'process_env', subscriptionEmail: null },
    }));

    expect(screen.queryByTestId(NOTICE_TOGGLE)).toBeNull();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });
});

describe('Antigravity account evidence', () => {
  it('shows the connected account even before the first ACP session', () => {
    render(<AccountContent agent="antigravity" authStatus={apiKeyStatus({
      method: 'Google OAuth',
      email: 'fixture@example.test',
      antigravityAccount: {state: 'stored'},
    })} onLogin={() => {}} />);
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Logged in as fixture@example.test')).toBeTruthy();
    expect(screen.queryByTestId('antigravity-account-tier')).toBeNull();
  });

  it('renders only the plan from the most recent passive verified ACP session', () => {
    render(<AccountContent agent="antigravity" authStatus={apiKeyStatus({
      method: 'Google OAuth',
      antigravityAccount: {state: 'verified', tier: 'Google AI Pro', observedAt: Date.now()},
    })} onLogin={() => {}} />);
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByTestId('antigravity-account-tier').textContent).toBe('Google AI Pro');
  });

  it('keeps a valid login without an email or a verified plan', () => {
    render(<AccountContent agent="antigravity" authStatus={apiKeyStatus({
      method: 'Google OAuth',
      email: null,
      antigravityAccount: {state: 'unknown', tier: 'stale'},
    })} onLogin={() => {}} />);
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.queryByText(/Logged in as/)).toBeNull();
    expect(screen.queryByTestId('antigravity-account-tier')).toBeNull();
  });

  it('hides the previous account when ACP requires login', () => {
    render(<AccountContent agent="antigravity" authStatus={apiKeyStatus({
      authenticated: false,
      email: 'previous@example.test',
      antigravityAccount: {state: 'auth_required'},
    })} onLogin={() => {}} />);
    expect(screen.getByText('Not connected')).toBeTruthy();
    expect(screen.queryByText(/previous@example.test/)).toBeNull();
    expect(screen.queryByTestId('antigravity-account-tier')).toBeNull();
  });
});

describe('Account details on demand', () => {
  it('fills in a missing Antigravity email without showing an expired plan', async () => {
    accountDetails.mockResolvedValueOnce(Response.json({ data: { email: 'live@example.test' } }));
    render(<AccountContent agent="antigravity" authStatus={apiKeyStatus({
      method: 'Google OAuth', email: null,
      antigravityAccount: {state: 'verified', tier: 'stale', observedAt: 1},
    })} onLogin={() => {}} />);
    expect(await screen.findByText('Logged in as live@example.test')).toBeTruthy();
    expect(screen.queryByText('stale')).toBeNull();
  });

  it('does not treat a Codex login placeholder as an account identity', () => {
    accountDetails.mockClear();
    render(<AccountContent agent="codex" authStatus={apiKeyStatus({
      method: 'credentials_file', email: 'Authenticated',
    })} onLogin={() => {}} />);
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.queryByText(/Logged in as/)).toBeNull();
    expect(accountDetails).not.toHaveBeenCalled();
  });

  it('shows the Codex plan only for the matching login and clears it on switch', async () => {
    const status = apiKeyStatus({ method: 'credentials_file', email: 'first@example.test' });
    accountDetails.mockResolvedValueOnce(Response.json({ data: { email: status.email, plan: 'ChatGPT Plus' } }));
    const { rerender } = render(<AccountContent agent="codex" authStatus={status} onLogin={() => {}} />);
    expect(await screen.findByText('ChatGPT Plus')).toBeTruthy();
    expect(screen.getByText('Current plan')).toBeTruthy();
    rerender(<AccountContent agent="codex" authStatus={{ ...status, email: 'other@example.test' }} onLogin={() => {}} />);
    expect(screen.queryByText('ChatGPT Plus')).toBeNull();
  });
});

describe('Switching account panels', () => {
  it('renders both accounts immediately on return without repeating either probe', async () => {
    accountDetails.mockClear();
    const google = apiKeyStatus({ method: 'Google OAuth', email: null,
      antigravityAccount: { state: 'verified', tier: 'Google AI Pro', observedAt: Date.now() - 3600_000 } });
    const codex = apiKeyStatus({ method: 'credentials_file', email: 'one@example.test' });
    accountDetails.mockResolvedValueOnce(Response.json({ data: { email: 'google@example.test', expiresAt: Date.now() + 86400_000 } }));
    accountDetails.mockResolvedValueOnce(Response.json({ data: { email: codex.email, plan: 'ChatGPT Plus', expiresAt: Date.now() + 86400_000 } }));
    const googlePanel = <AccountContent agent="antigravity" authStatus={google} onLogin={() => {}} />;
    const codexPanel = <AccountContent agent="codex" authStatus={codex} onLogin={() => {}} />;
    const { rerender } = render(googlePanel);
    await screen.findByText('Logged in as google@example.test');
    rerender(codexPanel);
    await screen.findByText('ChatGPT Plus');
    rerender(googlePanel);
    expect(screen.getByText('Logged in as google@example.test')).toBeTruthy();
    expect(screen.getByText('Google AI Pro')).toBeTruthy();
    rerender(codexPanel);
    expect(screen.getByText('ChatGPT Plus')).toBeTruthy();
    expect(accountDetails).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous plan during a background refresh and then replaces it', async () => {
    const status = apiKeyStatus({ method: 'credentials_file', email: 'refresh@example.test' });
    const expiresAt = Date.now() + 86_400_000;
    accountDetails.mockResolvedValueOnce(Response.json({ data: { email: status.email, plan: 'ChatGPT Plus', expiresAt } }));
    const panel = <AccountContent agent="codex" authStatus={status} onLogin={() => {}} />;
    const first = render(panel);
    await screen.findByText('ChatGPT Plus');
    first.unmount();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
    try {
      let finish!: (value: Response) => void;
      accountDetails.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      render(panel);
      expect(screen.getByText('ChatGPT Plus')).toBeTruthy();
      await act(async () => finish(Response.json({ data: { email: status.email, plan: 'ChatGPT Pro' } })));
      expect(screen.getByText('ChatGPT Pro')).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  it('drops expired information on HTTP failure and stops retrying after two attempts', async () => {
    const status = apiKeyStatus({ method: 'credentials_file', email: 'offline@example.test' });
    const expiresAt = Date.now() + 86_400_000;
    accountDetails.mockClear();
    accountDetails.mockResolvedValueOnce(Response.json({ data: { email: status.email, plan: 'ChatGPT Plus', expiresAt } }));
    const panel = <AccountContent agent="codex" authStatus={status} onLogin={() => {}} />;
    const first = render(panel);
    await screen.findByText('ChatGPT Plus');
    first.unmount();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      vi.setSystemTime(expiresAt);
      for (let i = 0; i < 3; i++) accountDetails.mockResolvedValueOnce(new Response(null, { status: 503 }));
      render(panel);
      await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
      expect(screen.queryByText('ChatGPT Plus')).toBeNull();
      expect(screen.getByText('Connected')).toBeTruthy();
      expect(accountDetails).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      warning.mockRestore();
    }
  });
});
