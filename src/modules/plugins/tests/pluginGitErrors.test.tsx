import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';

import { i18n, switchLanguage } from '@/modules/i18n';
import { PluginsProvider, usePlugins } from '@/modules/plugins/context/PluginsContext';
import PluginSettingsTab from '@/modules/plugins/PluginSettingsTab';
import type { Plugin } from '@/shared/types';
import { initI18n } from '@/modules/i18n';

// Copy assertions need real translations; bundles load per language (see docs/archive/侧栏-Git-插件-PWA与移动端_2026-12-25.md).
await initI18n();

type StubbedReply = { status: number; body: unknown };

// Every plugin route hands its failures to the global error middleware, which
// answers with the structured AppError envelope.
const envelope = (code: string, message: string, details: unknown = { gitCommand: 'git clone', exitCode: 128, gitOutput: 'fatal: …' }) => ({
  success: false,
  error: { code, message, details },
});

const AUTH_MESSAGE = 'Could not install the plugin: git could not authenticate to the repository\'s host, '
  + 'so the repository is private or does not exist.';
const UPDATE_MESSAGE = 'Could not update the plugin: the repository was not found. Check the URL.';

const installedPlugin: Plugin = {
  name: 'private-demo',
  displayName: 'Private Demo',
  version: '1.0.0',
  description: '',
  author: '',
  icon: '',
  type: 'module',
  slot: 'tab',
  entry: 'index.js',
  server: null,
  permissions: [],
  enabled: true,
  serverRunning: false,
  dirName: 'private-demo',
  repoUrl: 'https://git.example.test/acme/private-demo',
};

// `api.plugins.*` calls the global fetch, so stubbing it drives the real
// PluginsProvider and settings tab without module mocks.
function stubPluginsApi(replies: Record<string, StubbedReply>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const reply = replies[url] ?? { status: 404, body: { error: 'Not found' } };
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

function renderPluginSettings() {
  render(
    <PluginsProvider>
      <PluginSettingsTab />
    </PluginsProvider>,
  );
}

describe('Settings > Plugins shows why a git install or update failed', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the message of a failed install and keeps the settings view', async () => {
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [] } },
      '/api/plugins/install': { status: 422, body: envelope('PLUGIN_GIT_AUTH_REQUIRED', AUTH_MESSAGE) },
    });
    renderPluginSettings();

    const input = await screen.findByLabelText('Plugin git repository URL');
    fireEvent.change(input, { target: { value: 'https://github.com/acme/private-plugin' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByText(AUTH_MESSAGE)).toBeTruthy();
    expect(screen.getByLabelText('Plugin git repository URL')).toBeTruthy();
  });

  it('shows the message of a failed update on the plugin card', async () => {
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [installedPlugin] } },
      '/api/plugins/private-demo/update': {
        status: 422,
        body: envelope('PLUGIN_GIT_REPO_NOT_FOUND', UPDATE_MESSAGE),
      },
    });
    renderPluginSettings();

    fireEvent.click(await screen.findByRole('button', { name: 'Pull latest from git' }));

    expect(await screen.findByText(UPDATE_MESSAGE)).toBeTruthy();
    expect(screen.getByText('Private Demo')).toBeTruthy();
  });
});

describe('Settings > Plugins reloads and surfaces a failed list load', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('re-fetches the plugin list when the settings tab opens after a failed load', async () => {
    // The provider's initial load fails; the settings tab's mount refresh
    // (this tab is conditionally mounted) must recover the list on its own.
    let listCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/plugins') {
        listCalls += 1;
        const reply: StubbedReply = listCalls === 1
          ? { status: 500, body: envelope('PLUGINS_UNREADABLE', 'Plugins directory is not readable', { path: '~/.cloudcli/plugins' }) }
          : { status: 200, body: { plugins: [installedPlugin] } };
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPluginSettings();
    await waitFor(() => expect(screen.getByText('Private Demo')).toBeTruthy());
    // Two list requests: the provider's mount load plus the tab's refresh.
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/plugins')).toHaveLength(2);
  });

  it('shows a load failure with retry, and recovers when the retry succeeds', async () => {
    let listReply: StubbedReply = {
      status: 500,
      body: envelope('PLUGINS_UNREADABLE', 'Plugins directory is not readable', { path: '~/.cloudcli/plugins' }),
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/plugins') return new Response(JSON.stringify(listReply.body), { status: listReply.status, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }));

    renderPluginSettings();

    expect(await screen.findByText("Couldn't load the installed plugins.")).toBeTruthy();
    expect(screen.getByText('Plugins directory is not readable')).toBeTruthy();

    listReply = { status: 200, body: { plugins: [installedPlugin] } };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Private Demo')).toBeTruthy();
    expect(screen.queryByText("Couldn't load the installed plugins.")).toBeNull();
  });
});

describe('PluginsContext reads the structured error envelope of every plugin call', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the message of a failed uninstall', async () => {
    const message = 'Plugin directory is busy';
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [installedPlugin] } },
      '/api/plugins/private-demo': { status: 409, body: envelope('PLUGIN_BUSY', message, { path: 'private-demo' }) },
    });
    renderPluginSettings();

    // The first click asks for confirmation, the banner's Remove button confirms.
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall plugin' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByText('Private Demo')).toBeTruthy();
  });

  it('shows the message of a failed enable/disable toggle', async () => {
    const message = 'Plugin server could not be stopped';
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [installedPlugin] } },
      '/api/plugins/private-demo/enable': { status: 500, body: envelope('PLUGIN_STOP_FAILED', message, { pid: 42 }) },
    });
    renderPluginSettings();

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Disable Private Demo' }));

    expect(await screen.findByText(message)).toBeTruthy();
  });

  it('exposes the message of a failed plugin list as pluginsError', async () => {
    const message = 'Plugins directory is not readable';
    stubPluginsApi({
      '/api/plugins': { status: 500, body: envelope('PLUGINS_UNREADABLE', message, { path: '~/.claude-code-ui/plugins' }) },
    });

    const { result } = renderHook(() => usePlugins(), { wrapper: PluginsProvider });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.pluginsError).toBe(message);
  });
});

it('localizes installed and recommended plugin cards in Korean', async () => {
  const previous = i18n.language;
  // switchLanguage first merges the ko bundle; a bare changeLanguage would
  // re-render with this fork's lazy loader still empty.
  await switchLanguage('ko');
  stubPluginsApi({
    '/api/plugins': {
      status: 200,
      body: {
        plugins: [
          installedPlugin,
          { ...installedPlugin, name: 'web-terminal', displayName: 'Integrated Terminal', description: 'Terminal manifest text' },
          { ...installedPlugin, name: 'codex-usage', displayName: 'Codex Usage', description: 'Codex manifest text' },
        ],
      },
    },
  });

  try {
    renderPluginSettings();
    expect(await screen.findByRole('checkbox', { name: '비활성화 터미널' })).toBeTruthy();
    expect(screen.getByText('CloudCLI에서 셸을 사용할 수 있는 통합 웹 터미널입니다.')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '비활성화 Codex 사용량' })).toBeTruthy();
    expect(screen.getByText('Claude 사용량')).toBeTruthy();
    expect(screen.getByText('Private Demo')).toBeTruthy();
    expect(screen.queryByText('tab')).toBeNull();

    await act(() => switchLanguage('en'));
    expect(screen.getByRole('checkbox', { name: 'Disable Integrated Terminal' })).toBeTruthy();
    expect(screen.getByText('Terminal manifest text')).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
    await act(() => switchLanguage(previous));
  }
});
