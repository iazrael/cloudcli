import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import type { Project, ProjectSession, ShellExitState, ShellLaunchMode } from '@/shared/types';
import { TERMINAL_INIT_DELAY_MS } from '@/shared/constants';
import { getShellWebSocketUrl, parseShellMessage, sendSocketMessage } from '@/modules/shell/utils/socket';
import { readSelectedProvider } from '@/shared/selectedProvider';

const ANSI_ESCAPE_REGEX =
  /(?:\u001B\[[0-?]*[ -/]*[@-~]|\u009B[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u009D[^\u0007\u009C]*(?:\u0007|\u009C)|\u001B[PX^_][^\u001B]*\u001B\\|[\u0090\u0098\u009E\u009F][^\u009C]*\u009C|\u001B[@-Z\\-_])/g;
const PROCESS_EXIT_REGEX = /Process exited with code (\d+)/;

type UseShellConnectionOptions = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  fitAddonRef: MutableRefObject<FitAddon | null>;
  selectedProjectRef: MutableRefObject<Project | null | undefined>;
  selectedSessionRef: MutableRefObject<ProjectSession | null | undefined>;
  initialCommandRef: MutableRefObject<string | null | undefined>;
  isPlainShellRef: MutableRefObject<boolean>;
  modeRef?: MutableRefObject<ShellLaunchMode>;
  bypassPermissionsRef: MutableRefObject<boolean>;
  isDarkModeRef: MutableRefObject<boolean>;
  onProcessCompleteRef: MutableRefObject<((exitCode: number) => void) | null | undefined>;
  isInitialized: boolean;
  autoConnect: boolean;
  targetKey?: string;
  closeSocket: () => void;
  clearTerminalScreen: () => void;
  onOutputRef?: MutableRefObject<(() => void) | null>;
};

type UseShellConnectionResult = {
  isConnected: boolean;
  isConnecting: boolean;
  exitState: ShellExitState | null;
  claudeLaunchColorScheme: 'light' | 'dark' | null;
  closeSocket: () => void;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
};

function deriveFallbackMode(
  isPlainShell: boolean,
  initialCommand: string | null | undefined,
): ShellLaunchMode {
  if (isPlainShell) {
    return initialCommand ? 'command' : 'interactive';
  }
  return 'agent';
}

export function useShellConnection({
  wsRef,
  terminalRef,
  fitAddonRef,
  selectedProjectRef,
  selectedSessionRef,
  initialCommandRef,
  isPlainShellRef,
  modeRef,
  bypassPermissionsRef,
  isDarkModeRef,
  onProcessCompleteRef,
  isInitialized,
  autoConnect,
  targetKey,
  closeSocket,
  clearTerminalScreen,
  onOutputRef,
}: UseShellConnectionOptions): UseShellConnectionResult {
  // Tracks whether the `/shell` websocket is open and ready to exchange frames.
  const [isConnected, setIsConnected] = useState(false);
  // Tracks an in-flight `/shell` websocket upgrade before `onopen` or `onerror` resolves.
  const [isConnecting, setIsConnecting] = useState(false);
  // Stores the last PTY exit code/signal so the UI can show an explicit ended state without clearing terminal output or auto-looping.
  const [exitState, setExitState] = useState<ShellExitState | null>(null);
  // The theme the server says the Claude CLI in this pty was launched for. Only
  // the server knows it: a reconnect can reattach to a CLI started in another
  // theme. Null when the pty runs anything else or no socket is open.
  const [claudeLaunchColorScheme, setClaudeLaunchColorScheme] = useState<'light' | 'dark' | null>(null);
  const connectingRef = useRef(false);
  const forceRestartOnInitRef = useRef(false);
  const suppressAutoConnectRef = useRef(false);
  const hasNotifiedCompletionRef = useRef(false);
  const closedByExitRef = useRef(false);
  // Tracks whether the one-time initial auto-connect has already fired for the
  // current project/session target, preventing tight 0ms reconnect loops on failure.
  const hasAttemptedAutoConnectRef = useRef(false);
  const lastTargetKeyRef = useRef<string | null>(null);

  const notifyProcessCompletionOnce = useCallback(
    (exitCode: number) => {
      if (hasNotifiedCompletionRef.current) {
        return;
      }
      hasNotifiedCompletionRef.current = true;
      onProcessCompleteRef.current?.(exitCode);
    },
    [onProcessCompleteRef],
  );

  const handleProcessCompletion = useCallback(
    (output: string) => {
      const activeMode =
        modeRef?.current ?? deriveFallbackMode(isPlainShellRef.current, initialCommandRef.current);
      if (activeMode !== 'command' || !onProcessCompleteRef.current) {
        return;
      }

      const sanitizedOutput = output.replace(ANSI_ESCAPE_REGEX, '');
      const cleanOutput = sanitizedOutput;
      if (cleanOutput.includes('Process exited with code 0')) {
        notifyProcessCompletionOnce(0);
        return;
      }

      const match = cleanOutput.match(PROCESS_EXIT_REGEX);
      if (!match) {
        return;
      }

      const exitCode = Number.parseInt(match[1], 10);
      if (!Number.isNaN(exitCode) && exitCode !== 0) {
        notifyProcessCompletionOnce(exitCode);
      }
    },
    [initialCommandRef, isPlainShellRef, modeRef, notifyProcessCompletionOnce, onProcessCompleteRef],
  );

  const handleSocketMessage = useCallback(
    (rawPayload: string) => {
      const message = parseShellMessage(rawPayload);
      if (!message) {
        console.error('[Shell] Error handling WebSocket message:', rawPayload);
        return;
      }

      if (message.type === 'output') {
        const output = typeof message.data === 'string' ? message.data : '';
        handleProcessCompletion(output);
        terminalRef.current?.write(output);
        onOutputRef?.current?.();
        return;
      }

      if (message.type === 'error') {
        // The server sends this instead of spawning a PTY, then keeps the
        // socket open — so without writing it out the terminal just stays
        // blank forever under a green "connected" dot. Deliberately not
        // closing the socket: `onclose` clears the screen and would erase
        // the very message being surfaced here.
        const detail = typeof message.message === 'string' && message.message
          ? message.message
          : 'Shell error';
        terminalRef.current?.write(`\r\n\x1b[31m${detail}\x1b[0m\r\n`);
        return;
      }

      if (message.type === 'claude_theme') {
        const { colorScheme } = message;
        setClaudeLaunchColorScheme(colorScheme === 'light' || colorScheme === 'dark' ? colorScheme : null);
        return;
      }

      if (message.type === 'exit') {
        const exitCode =
          typeof message.exitCode === 'number' && Number.isFinite(message.exitCode)
            ? message.exitCode
            : 0;
        const signal =
          typeof message.signal === 'number' && Number.isFinite(message.signal)
            ? message.signal
            : null;
        notifyProcessCompletionOnce(exitCode);
        setExitState({ exitCode, signal });
        closedByExitRef.current = true;
        setIsConnected(false);
        setIsConnecting(false);
        setClaudeLaunchColorScheme(null);
        connectingRef.current = false;
        closeSocket();
      }
    },
    [closeSocket, handleProcessCompletion, notifyProcessCompletionOnce, onOutputRef, terminalRef],
  );

  const connectWebSocket = useCallback(
    (isConnectionLocked = false) => {
      if ((connectingRef.current && !isConnectionLocked) || isConnecting || isConnected) {
        return;
      }

      try {
        const wsUrl = getShellWebSocketUrl();
        if (!wsUrl) {
          connectingRef.current = false;
          setIsConnecting(false);
          return;
        }

        connectingRef.current = true;
        hasNotifiedCompletionRef.current = false;
        closedByExitRef.current = false;

        const socket = new WebSocket(wsUrl);
        wsRef.current = socket;

        socket.onopen = () => {
          setExitState(null);
          setIsConnected(true);
          setIsConnecting(false);
          connectingRef.current = false;

          window.setTimeout(() => {
            const currentTerminal = terminalRef.current;
            const currentFitAddon = fitAddonRef.current;
            const currentProject = selectedProjectRef.current;
            if (!currentTerminal || !currentFitAddon || !currentProject) {
              return;
            }

            currentFitAddon.fit();
            const forceRestart = forceRestartOnInitRef.current;
            forceRestartOnInitRef.current = false;

            const activeMode =
              modeRef?.current ??
              deriveFallbackMode(isPlainShellRef.current, initialCommandRef.current);
            const isAgentMode = activeMode === 'agent';

            sendSocketMessage(socket, {
              type: 'init',
              mode: activeMode,
              projectPath: currentProject.fullPath || currentProject.path || '',
              sessionId: isAgentMode ? (selectedSessionRef.current?.id || null) : null,
              hasSession: isAgentMode ? Boolean(selectedSessionRef.current) : false,
              provider: isAgentMode
                ? (selectedSessionRef.current?.__provider || readSelectedProvider())
                : 'plain-shell',
              cols: currentTerminal.cols,
              rows: currentTerminal.rows,
              initialCommand: activeMode === 'interactive' ? null : initialCommandRef.current,
              isPlainShell: !isAgentMode,
              forceRestart,
              // Launch-time flag: bypass mode can only join the CLI's
              // shift+tab cycle when claude starts with it.
              bypassPermissions: isAgentMode ? bypassPermissionsRef.current : false,
              // Launch-time too: a CLI picks its colours when it starts.
              colorScheme: isDarkModeRef.current ? 'dark' : 'light',
            });
          }, TERMINAL_INIT_DELAY_MS);
        };

        socket.onmessage = (event) => {
          const rawPayload = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          handleSocketMessage(rawPayload);
        };

        socket.onclose = () => {
          setIsConnected(false);
          setIsConnecting(false);
          setClaudeLaunchColorScheme(null);
          connectingRef.current = false;
          if (closedByExitRef.current) {
            closedByExitRef.current = false;
            return;
          }
          clearTerminalScreen();
        };

        socket.onerror = () => {
          setIsConnected(false);
          setIsConnecting(false);
          connectingRef.current = false;
        };
      } catch {
        setIsConnected(false);
        setIsConnecting(false);
        connectingRef.current = false;
        forceRestartOnInitRef.current = false;
      }
    },
    [
      bypassPermissionsRef,
      clearTerminalScreen,
      fitAddonRef,
      handleSocketMessage,
      initialCommandRef,
      isConnected,
      isConnecting,
      isDarkModeRef,
      isPlainShellRef,
      modeRef,
      selectedProjectRef,
      selectedSessionRef,
      terminalRef,
      wsRef,
    ],
  );

  const connectToShell = useCallback((options?: { forceRestart?: boolean }) => {
    if (!isInitialized || isConnected || isConnecting || connectingRef.current) {
      return;
    }

    setExitState(null);
    forceRestartOnInitRef.current = Boolean(options?.forceRestart);
    suppressAutoConnectRef.current = false;
    connectingRef.current = true;
    setIsConnecting(true);
    connectWebSocket(true);
  }, [connectWebSocket, isConnected, isConnecting, isInitialized]);

  const disconnectFromShell = useCallback((options?: { suppressAutoConnect?: boolean }) => {
    if (options?.suppressAutoConnect) {
      suppressAutoConnectRef.current = true;
    }

    closedByExitRef.current = false;
    setExitState(null);
    closeSocket();
    clearTerminalScreen();
    setIsConnected(false);
    setIsConnecting(false);
    setClaudeLaunchColorScheme(null);
    connectingRef.current = false;
    forceRestartOnInitRef.current = false;
  }, [clearTerminalScreen, closeSocket]);

  useEffect(() => {
    const currentMode =
      modeRef?.current ?? deriveFallbackMode(isPlainShellRef.current, initialCommandRef.current);
    const currentProjectKey =
      selectedProjectRef.current?.fullPath || selectedProjectRef.current?.path || '';
    const currentSessionId = selectedSessionRef.current?.id || null;
    const resolvedTargetKey =
      targetKey ??
      (currentMode === 'interactive'
        ? `${currentProjectKey}::interactive`
        : currentMode === 'command'
          ? `${currentProjectKey}::command::${initialCommandRef.current ?? ''}`
          : `${currentProjectKey}::agent::${currentSessionId ?? 'default'}`);

    if (lastTargetKeyRef.current !== resolvedTargetKey) {
      lastTargetKeyRef.current = resolvedTargetKey;
      hasAttemptedAutoConnectRef.current = false;
    }

    if (
      !autoConnect ||
      suppressAutoConnectRef.current ||
      hasAttemptedAutoConnectRef.current ||
      !isInitialized ||
      isConnecting ||
      isConnected
    ) {
      return;
    }

    hasAttemptedAutoConnectRef.current = true;
    connectToShell();
  }, [
    autoConnect,
    connectToShell,
    initialCommandRef,
    isConnected,
    isConnecting,
    isInitialized,
    isPlainShellRef,
    modeRef,
    selectedProjectRef,
    selectedSessionRef,
    targetKey,
  ]);

  return {
    isConnected,
    isConnecting,
    exitState,
    claudeLaunchColorScheme,
    closeSocket,
    connectToShell,
    disconnectFromShell,
  };
}
