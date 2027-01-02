import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StandaloneShell } from '@/modules/standalone-shell';
import { Shell } from '@/modules/shell';
import { useShellRuntime } from '@/modules/shell/hooks/useShellRuntime';
import { TERMINAL_INIT_DELAY_MS } from '@/shared/constants';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import type { Project, ProjectSession } from '@/shared/types';
import { resetUserPreferences } from '@/shared/userSettings';

const { terminalWrites, terminalClears } = vi.hoisted(() => ({
  terminalWrites: [] as string[],
  terminalClears: { count: 0 },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown>;
    cols = 90;
    rows = 28;
    buffer = {
      active: {
        baseY: 0,
        cursorY: 0,
        viewportY: 0,
        length: 1,
        getLine: () => ({ translateToString: () => '' }),
      },
    };

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
    }

    loadAddon() {}
    open() {}
    focus() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return { dispose() {} };
    }
    getSelection() {
      return '';
    }
    hasSelection() {
      return false;
    }
    clear() {
      terminalClears.count += 1;
    }
    write(chunk: string) {
      terminalWrites.push(chunk);
    }
    refresh() {}
    dispose() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/addon-clipboard', () => ({ ClipboardAddon: class {} }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }));
vi.mock('@/modules/shell/utils/socket', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getShellWebSocketUrl: () => 'ws://localhost/shell',
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];

  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor() {
    FakeSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }
}

const projectA: Project = {
  id: 'proj-a',
  projectId: 'proj-a',
  name: 'cloudcli',
  displayName: 'cloudcli',
  path: '/tmp/cloudcli',
  fullPath: '/tmp/cloudcli',
};

const projectB: Project = {
  id: 'proj-b',
  projectId: 'proj-b',
  name: 'other-repo',
  displayName: 'other-repo',
  path: '/tmp/other-repo',
  fullPath: '/tmp/other-repo',
};

function makeSession(id: string): ProjectSession {
  return {
    id,
    summary: `Session ${id}`,
    __provider: 'claude',
  } as ProjectSession;
}

describe('Stage A interactive shell launch and lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('WebSocket', FakeSocket);
    localStorage.clear();
    resetUserPreferences();
    FakeSocket.instances = [];
    terminalWrites.length = 0;
    terminalClears.count = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends mode=interactive without chat sessionId and stays connected across 10 chat session changes', () => {
    let latestRuntime: ReturnType<typeof useShellRuntime> | null = null;
    const handleRuntime = (runtime: ReturnType<typeof useShellRuntime>) => {
      latestRuntime = runtime;
    };

    function Harness({
      session,
      onRuntime,
    }: {
      session: ProjectSession | null;
      onRuntime: (runtime: ReturnType<typeof useShellRuntime>) => void;
    }) {
      const runtime = useShellRuntime({
        selectedProject: projectA,
        selectedSession: session,
        initialCommand: null,
        mode: 'interactive',
        bypassPermissions: true,
        minimal: false,
        autoConnect: true,
        isRestarting: false,
      });
      React.useEffect(() => {
        onRuntime(runtime);
      });
      return <div ref={runtime.terminalContainerRef} />;
    }

    const view = render(
      <ThemeProvider>
        <Harness session={makeSession('s-0')} onRuntime={handleRuntime} />
      </ThemeProvider>,
    );

    expect(FakeSocket.instances.length).toBe(1);
    const socket = FakeSocket.instances[0];

    act(() => {
      socket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    const parsedSent = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    const initFrame = parsedSent.find((frame) => frame.type === 'init');
    expect(initFrame).toBeDefined();
    expect(initFrame?.mode).toBe('interactive');
    expect(initFrame?.projectPath).toBe('/tmp/cloudcli');
    expect(initFrame?.sessionId).toBeNull();
    expect(initFrame?.hasSession).toBe(false);
    expect(initFrame?.bypassPermissions).toBe(false);

    // Switch chat sessions 10 times within the same project: socket must not close or clear screen
    for (let i = 1; i <= 10; i += 1) {
      view.rerender(
        <ThemeProvider>
          <Harness session={makeSession(`s-${i}`)} onRuntime={handleRuntime} />
        </ThemeProvider>,
      );
    }

    expect(FakeSocket.instances.length).toBe(1);
    expect(socket.closed).toBe(false);
    expect(latestRuntime!.isConnected).toBe(true);
    expect(terminalClears.count).toBe(0);
  });

  it('transitions to an explicit exited state without clearing output or auto-reconnecting, and invokes onComplete once for command shells', () => {
    const onComplete = vi.fn();

    render(
      <ThemeProvider>
        <StandaloneShell
          project={projectA}
          command="codex login"
          onComplete={onComplete}
          minimal={true}
        />
      </ThemeProvider>,
    );

    expect(FakeSocket.instances.length).toBe(1);
    const socket = FakeSocket.instances[0];

    act(() => {
      socket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    const parsedSent = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    const initFrame = parsedSent.find((frame) => frame.type === 'init');
    expect(initFrame?.mode).toBe('command');
    expect(initFrame?.initialCommand).toBe('codex login');

    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'output',
          data: 'Login completed\r\nProcess exited with code 0\r\n',
        }),
      });
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'exit',
          exitCode: 0,
          signal: null,
        }),
      });
    });

    // Must report completion once, preserve printed terminal output, and NOT enter a reconnect loop
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(0);
    expect(terminalClears.count).toBe(0);
    expect(FakeSocket.instances.length).toBe(1);
  });

  it('renders the exited banner for interactive shells and reopens with forceRestart only when the user clicks Reopen', () => {
    render(
      <ThemeProvider>
        <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    expect(FakeSocket.instances.length).toBe(1);
    const firstSocket = FakeSocket.instances[0];

    act(() => {
      firstSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    act(() => {
      firstSocket.onmessage?.({
        data: JSON.stringify({ type: 'exit', exitCode: 130, signal: null }),
      });
    });

    // No background auto-reconnect loop; exited banner is shown while output stays untouched
    expect(FakeSocket.instances.length).toBe(1);
    expect(terminalClears.count).toBe(0);
    const banner = screen.getByTestId('shell-exited-banner');
    expect(banner.textContent).toContain('130');

    const reopenButton = banner.querySelector('button');
    expect(reopenButton).not.toBeNull();
    act(() => {
      fireEvent.click(reopenButton!);
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(FakeSocket.instances.length).toBe(2);
    const secondSocket = FakeSocket.instances[1];
    act(() => {
      secondSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    const parsedSent = secondSocket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    const initFrame = parsedSent.find((frame) => frame.type === 'init');
    expect(initFrame?.mode).toBe('interactive');
    expect(initFrame?.forceRestart).toBe(true);
  });

  it('ordinary Connect after network drop sends forceRestart=false to preserve the running PTY, while Header Restart sends forceRestart=true', () => {
    render(
      <ThemeProvider>
        <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    expect(FakeSocket.instances.length).toBe(1);
    const firstSocket = FakeSocket.instances[0]!;
    act(() => {
      firstSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    // Simulate an unexpected mobile network drop (socket closes without an `exit` frame)
    act(() => {
      firstSocket.close();
    });

    // Click the Connect button on ShellConnectionOverlay -> must reconnect WITHOUT forceRestart
    const connectButton = screen.getByRole('button', { name: /connect/i });
    act(() => {
      fireEvent.click(connectButton);
    });

    expect(FakeSocket.instances.length).toBe(2);
    const reconnectSocket = FakeSocket.instances[1]!;
    act(() => {
      reconnectSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    const reconnectFrames = reconnectSocket.sent.map(
      (raw) => JSON.parse(raw) as Record<string, unknown>,
    );
    const reconnectInit = reconnectFrames.find((frame) => frame.type === 'init');
    expect(reconnectInit?.mode).toBe('interactive');
    expect(reconnectInit?.forceRestart).toBe(false);

    // Clicking the explicit Header Restart button tears down and sends forceRestart=true
    const restartButton = screen.getByRole('button', { name: /restart/i });
    act(() => {
      fireEvent.click(restartButton);
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(FakeSocket.instances.length).toBe(3);
    const restartSocket = FakeSocket.instances[2]!;
    act(() => {
      restartSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });

    const restartFrames = restartSocket.sent.map(
      (raw) => JSON.parse(raw) as Record<string, unknown>,
    );
    const restartInit = restartFrames.find((frame) => frame.type === 'init');
    expect(restartInit?.forceRestart).toBe(true);
  });

  it('logs resize send failures without caching the unsent dimensions so the next fit retries resize', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(
      <ThemeProvider>
        <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    const socket = FakeSocket.instances[0]!;
    let failSend = true;
    const origSend = socket.send.bind(socket);
    socket.send = (payload: string) => {
      const parsed = JSON.parse(payload) as { type?: string };
      if (parsed.type === 'resize' && failSend) {
        throw new Error('transient socket write failure');
      }
      origSend(payload);
    };

    act(() => {
      socket.onopen?.();
    });

    // Trigger window resize while resize send throws
    act(() => {
      window.dispatchEvent(new Event('resize'));
      vi.advanceTimersByTime(150);
    });
    expect(warnSpy).toHaveBeenCalled();
    expect(
      socket.sent.some((raw) => (JSON.parse(raw) as { type?: string }).type === 'resize'),
    ).toBe(false);

    // Recover socket.send and trigger another window resize with the SAME cols/rows: must retry and succeed!
    failSend = false;
    act(() => {
      window.dispatchEvent(new Event('resize'));
      vi.advanceTimersByTime(150);
    });
    expect(
      socket.sent.some((raw) => (JSON.parse(raw) as { type?: string }).type === 'resize'),
    ).toBe(true);
    warnSpy.mockRestore();
  });

  it('requires explicit confirmation before connecting when autoConnect is false, and switches to reconnect state only after a successful connection', () => {
    render(
      <ThemeProvider>
        <StandaloneShell
          project={projectA}
          mode="interactive"
          showHeader={false}
          autoConnect={false}
        />
      </ThemeProvider>,
    );

    // Must not spawn a WebSocket on initial entry
    expect(FakeSocket.instances.length).toBe(0);

    // Shows the initial terminal-connect confirmation state rather than reconnect copy
    const initialButton = screen.getByRole('button', { name: /connect terminal/i });
    expect(initialButton.getAttribute('title')).toMatch(/connect to terminal/i);
    expect(screen.queryByRole('button', { name: /shell\.actions\.connect|continue in shell/i })).toBeNull();

    // Clicking starts connecting; if the first attempt fails before opening, it returns to the initial state
    act(() => {
      fireEvent.click(initialButton);
    });
    expect(FakeSocket.instances.length).toBe(1);
    const failedSocket = FakeSocket.instances[0]!;
    act(() => {
      failedSocket.onerror?.();
      failedSocket.close();
    });

    const retryInitialButton = screen.getByRole('button', { name: /connect terminal/i });
    expect(retryInitialButton.getAttribute('title')).toMatch(/connect to terminal/i);

    // Clicking again and succeeding establishes the interactive shell
    act(() => {
      fireEvent.click(retryInitialButton);
    });
    expect(FakeSocket.instances.length).toBe(2);
    const liveSocket = FakeSocket.instances[1]!;
    act(() => {
      liveSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });
    expect(screen.queryByRole('button', { name: /connect terminal/i })).toBeNull();

    // After disconnecting a live session, the overlay switches to the reconnect state
    const disconnectButton = screen.getByRole('button', { name: /disconnect/i });
    act(() => {
      fireEvent.click(disconnectButton);
    });

    const reconnectButton = screen.getByRole('button', { name: /shell\.actions\.connect|continue in shell/i });
    expect(reconnectButton.getAttribute('title')).toMatch(/shell\.actions\.connectTitle|connect to shell/i);
    expect(screen.queryByRole('button', { name: /connect terminal/i })).toBeNull();

    // Clicking reconnect reuses the existing PTY (forceRestart=false)
    act(() => {
      fireEvent.click(reconnectButton);
    });
    expect(FakeSocket.instances.length).toBe(3);
    const reconnectSocket = FakeSocket.instances[2]!;
    act(() => {
      reconnectSocket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });
    const reconnectInit = reconnectSocket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .find((frame) => frame.type === 'init');
    expect(reconnectInit?.forceRestart).toBe(false);
  });

  it('resets initial connect state when switching project on a mounted connected Shell', () => {
    const view = render(
      <ThemeProvider>
        <Shell selectedProject={projectA} mode="interactive" autoConnect={false} />
      </ThemeProvider>,
    );

    const connectA = screen.getByRole('button', { name: /connect terminal/i });
    act(() => {
      fireEvent.click(connectA);
    });
    expect(FakeSocket.instances.length).toBe(1);
    const socketA = FakeSocket.instances[0]!;
    act(() => {
      socketA.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS);
    });
    expect(screen.queryByRole('button', { name: /connect terminal/i })).toBeNull();

    // Switch directly to projectB while projectA's socket is still connected.
    // The new target must show the initial Connect Terminal state, not stale reconnect copy.
    view.rerender(
      <ThemeProvider>
        <Shell selectedProject={projectB} mode="interactive" autoConnect={false} />
      </ThemeProvider>,
    );

    expect(socketA.closed).toBe(true);
    expect(FakeSocket.instances.length).toBe(1);
    const connectB = screen.getByRole('button', { name: /connect terminal/i });
    expect(connectB.getAttribute('title')).toMatch(/connect to terminal/i);
    expect(screen.queryByRole('button', { name: /shell\.actions\.connect|continue in shell/i })).toBeNull();
  });
});
