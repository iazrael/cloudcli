import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';

import {
  prepareTerminalPastePayload,
  requiresPasteConfirmation,
} from '@/modules/shell/utils/shellKeyEncoding';
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import type {
  ShellLaunchMode,
  ShellPendingPasteState,
  ShellTargetSnapshot,
} from '@/shared/types';

// Automatic VT/xterm query replies (CPR, DSR, DA1/DA2/DA3, DECRQM, OSC 4/10/11/12, DCS) always start with ESC or 8-bit C1 introducers.
const TERMINAL_PROTOCOL_REPLY_PREFIX_REGEX = /^[\x1b\x90\x9b\x9d\x9f]/;

type UseShellInputGatewayOptions = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  projectKey: string;
  mode: ShellLaunchMode;
  isConnected: boolean;
  isActive?: boolean;
  onResetModifiers?: () => void;
};

type UseShellInputGatewayResult = {
  pendingPaste: ShellPendingPasteState | null;
  captureTargetSnapshot: () => ShellTargetSnapshot | null;
  isSnapshotActive: (snapshot: ShellTargetSnapshot | null) => snapshot is ShellTargetSnapshot;
  sendRawInput: (data: string, expectedSnapshot?: ShellTargetSnapshot | null) => boolean;
  sendTerminalData: (data: string) => boolean;
  pastePlainText: (text: string, snapshot?: ShellTargetSnapshot | null) => boolean;
  requestClipboardPaste: () => Promise<void>;
  handleNativePasteEvent: (event: ClipboardEvent) => void;
  confirmPendingPaste: () => boolean;
  submitManualPaste: (text: string) => boolean;
  cancelPendingPaste: () => void;
};

export function useShellInputGateway({
  wsRef,
  terminalRef,
  projectKey,
  mode,
  isConnected,
  isActive = true,
  onResetModifiers,
}: UseShellInputGatewayOptions): UseShellInputGatewayResult {
  const targetSessionKey = `${projectKey}::${mode}::${isConnected ? 'open' : 'closed'}::${isActive ? 'active' : 'hidden'}`;
  // Tracks the active target connection and visibility identity so any pending paste modal is discarded immediately on project switch, tab hide, or disconnect.
  const [trackedSessionKey, setTrackedSessionKey] = useState(targetSessionKey);
  // Holds an awaiting paste confirmation (multiline/control chars) or a native fallback dialog when clipboard access is denied.
  const [pendingPaste, setPendingPaste] = useState<ShellPendingPasteState | null>(null);

  const projectKeyRef = useRef(projectKey);
  const modeRef = useRef(mode);
  const isConnectedRef = useRef(isConnected);
  const isActiveRef = useRef(isActive);
  const generationRef = useRef(0);
  const lastTrackedTargetRef = useRef<{
    projectKey: string;
    mode: ShellLaunchMode;
    isConnected: boolean;
    isActive: boolean;
    socket: WebSocket | null;
  }>({
    projectKey,
    mode,
    isConnected,
    isActive,
    socket: null,
  });

  useEffect(() => {
    projectKeyRef.current = projectKey;
    modeRef.current = mode;
    isConnectedRef.current = isConnected;
    isActiveRef.current = isActive;

    const currentSocket = wsRef.current;
    const prev = lastTrackedTargetRef.current;
    if (
      prev.projectKey !== projectKey ||
      prev.mode !== mode ||
      prev.isConnected !== isConnected ||
      prev.isActive !== isActive ||
      prev.socket !== currentSocket
    ) {
      generationRef.current += 1;
      lastTrackedTargetRef.current = {
        projectKey,
        mode,
        isConnected,
        isActive,
        socket: currentSocket,
      };
    }
  }, [isActive, isConnected, mode, projectKey, wsRef]);

  const captureTargetSnapshot = useCallback((): ShellTargetSnapshot | null => {
    const socket = wsRef.current;
    if (
      !isActiveRef.current ||
      !isConnectedRef.current ||
      !socket ||
      socket.readyState !== WebSocket.OPEN
    ) {
      return null;
    }
    return {
      projectKey: projectKeyRef.current,
      mode: modeRef.current,
      socket,
      generation: generationRef.current,
    };
  }, [wsRef]);

  const isSnapshotActive = useCallback(
    (snapshot: ShellTargetSnapshot | null): snapshot is ShellTargetSnapshot => {
      if (!snapshot) {
        return false;
      }
      const currentSocket = wsRef.current;
      return (
        isActiveRef.current &&
        isConnectedRef.current &&
        currentSocket !== null &&
        currentSocket === snapshot.socket &&
        currentSocket.readyState === WebSocket.OPEN &&
        projectKeyRef.current === snapshot.projectKey &&
        modeRef.current === snapshot.mode &&
        generationRef.current === snapshot.generation
      );
    },
    [wsRef],
  );

  const sendRawInput = useCallback(
    (data: string, expectedSnapshot?: ShellTargetSnapshot | null): boolean => {
      if (!data) {
        return false;
      }
      if (expectedSnapshot !== undefined) {
        if (!isSnapshotActive(expectedSnapshot)) {
          return false;
        }
        sendSocketMessage(expectedSnapshot.socket, { type: 'input', data });
        return true;
      }

      const liveSnapshot = captureTargetSnapshot();
      if (!liveSnapshot) {
        return false;
      }
      return sendSocketMessage(liveSnapshot.socket, { type: 'input', data });
    },
    [captureTargetSnapshot, isSnapshotActive],
  );

  const sendTerminalData = useCallback(
    (data: string): boolean => {
      if (!data) {
        return false;
      }
      if (isActiveRef.current) {
        return sendRawInput(data);
      }
      // While the Shell tab is hidden in the background, user input and paste remain
      // blocked, but automatic xterm protocol responses (e.g. CPR cursor position or
      // OSC 10/11 color queries) must still reach the live PTY so CLIs do not time out.
      if (!TERMINAL_PROTOCOL_REPLY_PREFIX_REGEX.test(data)) {
        return false;
      }
      const socket = wsRef.current;
      if (!isConnectedRef.current || !socket || socket.readyState !== WebSocket.OPEN) {
        return false;
      }
      return sendSocketMessage(socket, { type: 'input', data });
    },
    [sendRawInput, wsRef],
  );

  const deliverPasteNow = useCallback(
    (text: string, snapshot: ShellTargetSnapshot): boolean => {
      if (!text || !isSnapshotActive(snapshot)) {
        return false;
      }
      onResetModifiers?.();
      const bracketedPasteMode = Boolean(terminalRef.current?.modes?.bracketedPasteMode);
      const payload = prepareTerminalPastePayload(text, bracketedPasteMode);
      sendSocketMessage(snapshot.socket, { type: 'input', data: payload });
      return true;
    },
    [isSnapshotActive, onResetModifiers, terminalRef],
  );

  const readBracketedPasteMode = useCallback((): boolean => {
    return Boolean(terminalRef.current?.modes?.bracketedPasteMode);
  }, [terminalRef]);

  const pastePlainText = useCallback(
    (text: string, snapshotArg?: ShellTargetSnapshot | null): boolean => {
      if (!text) {
        return false;
      }
      const snapshot = snapshotArg ?? captureTargetSnapshot();
      if (!isSnapshotActive(snapshot)) {
        setPendingPaste(null);
        return false;
      }

      if (requiresPasteConfirmation(text)) {
        setPendingPaste({
          kind: 'confirm',
          text,
          bracketedPasteMode: readBracketedPasteMode(),
          snapshot,
        });
        return false;
      }

      return deliverPasteNow(text, snapshot);
    },
    [captureTargetSnapshot, deliverPasteNow, isSnapshotActive, readBracketedPasteMode],
  );

  const requestClipboardPaste = useCallback(async (): Promise<void> => {
    const snapshot = captureTargetSnapshot();
    if (!snapshot) {
      return;
    }

    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      setPendingPaste({
        kind: 'manual',
        reason: 'permission-denied',
        bracketedPasteMode: readBracketedPasteMode(),
        snapshot,
      });
      return;
    }

    try {
      const clipText = await navigator.clipboard.readText();
      // Abort silently if the user switched project/worktree, closed, or reconnected while awaiting clipboard permission.
      if (!isSnapshotActive(snapshot)) {
        return;
      }
      if (!clipText) {
        setPendingPaste({
          kind: 'manual',
          reason: 'empty-clipboard',
          bracketedPasteMode: readBracketedPasteMode(),
          snapshot,
        });
        return;
      }
      pastePlainText(clipText, snapshot);
    } catch {
      if (!isSnapshotActive(snapshot)) {
        return;
      }
      setPendingPaste({
        kind: 'manual',
        reason: 'permission-denied',
        bracketedPasteMode: readBracketedPasteMode(),
        snapshot,
      });
    }
  }, [captureTargetSnapshot, isSnapshotActive, pastePlainText, readBracketedPasteMode]);

  const handleNativePasteEvent = useCallback(
    (event: ClipboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();

      const snapshot = captureTargetSnapshot();
      if (!snapshot) {
        return;
      }

      const clipboardData = event.clipboardData;
      if (!clipboardData) {
        return;
      }

      const plainText = clipboardData.getData('text/plain');
      if (plainText) {
        pastePlainText(plainText, snapshot);
        return;
      }

      const hasImageOrFile = Array.from(clipboardData.items ?? []).some(
        (item) => item.kind === 'file' || item.type.startsWith('image/'),
      );
      if (hasImageOrFile) {
        // Never upload pasted images or files implicitly; notify user via manual text paste dialog.
        setPendingPaste({
          kind: 'manual',
          reason: 'image-rejected',
          bracketedPasteMode: readBracketedPasteMode(),
          snapshot,
        });
      }
    },
    [captureTargetSnapshot, pastePlainText, readBracketedPasteMode],
  );

  const confirmPendingPaste = useCallback((): boolean => {
    if (!pendingPaste || pendingPaste.kind !== 'confirm') {
      setPendingPaste(null);
      return false;
    }
    const { text, snapshot } = pendingPaste;
    setPendingPaste(null);
    return deliverPasteNow(text, snapshot);
  }, [deliverPasteNow, pendingPaste]);

  const submitManualPaste = useCallback(
    (text: string): boolean => {
      if (!pendingPaste || pendingPaste.kind !== 'manual') {
        setPendingPaste(null);
        return false;
      }
      const { snapshot } = pendingPaste;
      setPendingPaste(null);
      if (!text) {
        return false;
      }
      return deliverPasteNow(text, snapshot);
    },
    [deliverPasteNow, pendingPaste],
  );

  const cancelPendingPaste = useCallback(() => {
    setPendingPaste(null);
  }, []);

  if (trackedSessionKey !== targetSessionKey) {
    setTrackedSessionKey(targetSessionKey);
    if (pendingPaste !== null) {
      setPendingPaste(null);
    }
  }

  return {
    pendingPaste,
    captureTargetSnapshot,
    isSnapshotActive,
    sendRawInput,
    sendTerminalData,
    pastePlainText,
    requestClipboardPaste,
    handleNativePasteEvent,
    confirmPendingPaste,
    submitManualPaste,
    cancelPendingPaste,
  };
}
