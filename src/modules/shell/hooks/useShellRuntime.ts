import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import { useShellTerminal } from '@/modules/shell/hooks/useShellTerminal';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  Project,
  ProjectSession,
  ShellExitState,
  ShellLaunchMode,
  ShellTerminalInteractionHandlers,
} from '@/shared/types';

type UseShellRuntimeOptions = {
  selectedProject: Project | null | undefined;
  selectedSession: ProjectSession | null | undefined;
  initialCommand: string | null | undefined;
  isPlainShell: boolean;
  mode?: ShellLaunchMode;
  bypassPermissions: boolean;
  minimal: boolean;
  autoConnect: boolean;
  isRestarting: boolean;
  isActive?: boolean;
  keyboardOpen?: boolean;
  interactionHandlersRef?: MutableRefObject<ShellTerminalInteractionHandlers | null>;
  onProcessComplete?: ((exitCode: number) => void) | null;
  onOutputRef?: MutableRefObject<(() => void) | null>;
};

type UseShellRuntimeResult = {
  terminalContainerRef: RefObject<HTMLDivElement>;
  terminalRef: MutableRefObject<Terminal | null>;
  wsRef: MutableRefObject<WebSocket | null>;
  isConnected: boolean;
  isInitialized: boolean;
  isConnecting: boolean;
  exitState?: ShellExitState | null;
  // A live Claude CLI was launched in the other theme and keeps those colours
  // until it is restarted.
  isClaudeThemeOutdated: boolean;
  showScrollToBottom?: boolean;
  hasUnreadScrollOutput?: boolean;
  inTouchFocusWindow?: () => boolean;
  scrollToBottom?: () => void;
  focusTerminalFromUserGesture?: () => void;
  blurTerminalInput?: () => void;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
};

export function useShellRuntime({
  selectedProject,
  selectedSession,
  initialCommand,
  isPlainShell,
  mode,
  bypassPermissions,
  minimal,
  autoConnect,
  isRestarting,
  isActive = true,
  keyboardOpen = false,
  interactionHandlersRef,
  onProcessComplete,
  onOutputRef,
}: UseShellRuntimeOptions): UseShellRuntimeResult {
  const { isDarkMode } = useTheme();
  const resolvedMode: ShellLaunchMode =
    mode ?? (isPlainShell ? (initialCommand ? 'command' : 'interactive') : 'agent');

  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const combinedOutputRef = useRef<(() => void) | null>(null);

  const selectedProjectRef = useRef(selectedProject);
  const selectedSessionRef = useRef(selectedSession);
  const initialCommandRef = useRef(initialCommand);
  const isPlainShellRef = useRef(isPlainShell);
  const modeRef = useRef<ShellLaunchMode>(resolvedMode);
  const bypassPermissionsRef = useRef(bypassPermissions);
  const isDarkModeRef = useRef(isDarkMode);
  const onProcessCompleteRef = useRef(onProcessComplete);
  const lastSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);

  // Keep mutable values in refs so websocket handlers always read current data.
  useEffect(() => {
    selectedProjectRef.current = selectedProject;
    selectedSessionRef.current = selectedSession;
    initialCommandRef.current = initialCommand;
    isPlainShellRef.current = isPlainShell;
    modeRef.current = resolvedMode;
    bypassPermissionsRef.current = bypassPermissions;
    isDarkModeRef.current = isDarkMode;
    onProcessCompleteRef.current = onProcessComplete;
  }, [
    selectedProject,
    selectedSession,
    initialCommand,
    isPlainShell,
    resolvedMode,
    bypassPermissions,
    isDarkMode,
    onProcessComplete,
  ]);

  const closeSocket = useCallback(() => {
    const activeSocket = wsRef.current;
    if (!activeSocket) {
      return;
    }

    if (
      activeSocket.readyState === WebSocket.OPEN ||
      activeSocket.readyState === WebSocket.CONNECTING
    ) {
      activeSocket.close();
    }

    wsRef.current = null;
  }, []);

  const {
    isInitialized,
    showScrollToBottom,
    hasUnreadScrollOutput,
    inTouchFocusWindow,
    clearTerminalScreen,
    disposeTerminal,
    scrollToBottom,
    focusTerminalFromUserGesture,
    blurTerminalInput,
    notifyTerminalOutput,
  } = useShellTerminal({
    terminalContainerRef,
    terminalRef,
    fitAddonRef,
    wsRef,
    selectedProject,
    minimal,
    isRestarting,
    isActive,
    mode: resolvedMode,
    keyboardOpen,
    interactionHandlersRef,
    closeSocket,
  });

  useEffect(() => {
    combinedOutputRef.current = () => {
      notifyTerminalOutput();
      onOutputRef?.current?.();
    };
  }, [notifyTerminalOutput, onOutputRef]);

  const projectTargetKey = selectedProject?.fullPath || selectedProject?.path || '';
  const targetKey =
    resolvedMode === 'interactive'
      ? `${projectTargetKey}::interactive`
      : resolvedMode === 'command'
        ? `${projectTargetKey}::command::${initialCommand ?? ''}`
        : `${projectTargetKey}::agent::${selectedSession?.id ?? 'default'}`;

  const {
    isConnected,
    isConnecting,
    exitState,
    claudeLaunchColorScheme,
    connectToShell,
    disconnectFromShell,
  } = useShellConnection({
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
    onOutputRef: combinedOutputRef,
  });

  const isClaudeThemeOutdated =
    isConnected &&
    claudeLaunchColorScheme !== null &&
    claudeLaunchColorScheme !== (isDarkMode ? 'dark' : 'light');

  useEffect(() => {
    if (!isRestarting) {
      return;
    }

    disconnectFromShell({ suppressAutoConnect: true });
    disposeTerminal();
  }, [disconnectFromShell, disposeTerminal, isRestarting]);

  useEffect(() => {
    if (selectedProject) {
      return;
    }

    disconnectFromShell();
    disposeTerminal();
  }, [disconnectFromShell, disposeTerminal, selectedProject]);

  useEffect(() => {
    const currentSessionId = selectedSession?.id ?? null;
    if (
      resolvedMode === 'agent' &&
      lastSessionIdRef.current !== currentSessionId &&
      isInitialized
    ) {
      disconnectFromShell();
    }

    lastSessionIdRef.current = currentSessionId;
  }, [disconnectFromShell, isInitialized, resolvedMode, selectedSession?.id]);

  return {
    terminalContainerRef,
    terminalRef,
    wsRef,
    isConnected,
    isInitialized,
    isConnecting,
    exitState,
    isClaudeThemeOutdated,
    showScrollToBottom,
    hasUnreadScrollOutput,
    inTouchFocusWindow,
    scrollToBottom,
    focusTerminalFromUserGesture,
    blurTerminalInput,
    connectToShell,
    disconnectFromShell,
  };
}
