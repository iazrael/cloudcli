import { isRetiredProvider } from '@shared/protocol/chatEvents';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { ArrowDown, ClipboardCheck, RotateCcw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@xterm/xterm/css/xterm.css';

import { getClaudeSettings } from '@/modules/chat';
import { useMobileKeyboard } from '@/modules/shell/hooks/useMobileKeyboard';
import { useShellInputGateway } from '@/modules/shell/hooks/useShellInputGateway';
import { useShellRuntime } from '@/modules/shell/hooks/useShellRuntime';
import ShellCopyOverlay from '@/modules/shell/modals/ShellCopyOverlay';
import ShellPasteModal from '@/modules/shell/modals/ShellPasteModal';
import ShellConnectionOverlay from '@/modules/shell/ShellConnectionOverlay';
import ShellEmptyState from '@/modules/shell/ShellEmptyState';
import ShellHeader from '@/modules/shell/ShellHeader';
import ShellLinkActionBar from '@/modules/shell/ShellLinkActionBar';
import ShellMinimalView from '@/modules/shell/ShellMinimalView';
import ShellTouchBar from '@/modules/shell/ShellTouchBar';
import {
  applyModifiersToTerminalData,
  formatOscClipboardPreview,
} from '@/modules/shell/utils/shellKeyEncoding';
import { extractTerminalLinksInRange } from '@/modules/shell/utils/shellTerminalLinks';
import { EMPTY_SHELL_MODIFIERS } from '@/shared/constants';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { readSelectedProvider } from '@/shared/selectedProvider';
import type {
  Project,
  ProjectSession,
  ShellCopyBufferSnapshot,
  ShellLaunchMode,
  ShellModifiers,
  ShellTerminalInteractionHandlers,
} from '@/shared/types';
import {
  copyTextToClipboard,
  getSessionTitle,
  isTouchCapableEnvironment,
  resolveShellLaunchMode,
} from '@/shared/utils';

const SHELL_RESTART_DELAY_MS = 200;
const COPY_BUFFER_PAGE_LINES = 200;

// CLI prompt overlay detection
const PROMPT_DEBOUNCE_MS = 500;
const PROMPT_BUFFER_SCAN_LINES = 20;
const PROMPT_OPTION_SCAN_LINES = 15;
const PROMPT_MAX_OPTIONS = 5;
const PROMPT_MIN_OPTIONS = 2;

type CliPromptOption = { number: string; label: string };

function readCopyBufferSnapshot(
  term: Terminal | null,
  pages: number,
): ShellCopyBufferSnapshot {
  if (!term) {
    return { totalLines: 0, loadedFrom: 0, text: '', pages };
  }
  const buffer = term.buffer.active;
  const totalLines = buffer.length;
  const windowLines = Math.max(1, pages) * COPY_BUFFER_PAGE_LINES;
  const loadedFrom = Math.max(0, totalLines - windowLines);
  const lines: string[] = [];
  for (let i = loadedFrom; i < totalLines; i += 1) {
    lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
  }
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') {
    lines.pop();
  }
  return {
    totalLines,
    loadedFrom,
    text: lines.join('\n'),
    pages,
    links: extractTerminalLinksInRange(term, loadedFrom, totalLines),
  };
}

type ShellProps = {
  selectedProject?: Project | null;
  selectedSession?: ProjectSession | null;
  initialCommand?: string | null;
  isPlainShell?: boolean;
  mode?: ShellLaunchMode;
  onProcessComplete?: ((exitCode: number) => void) | null;
  minimal?: boolean;
  autoConnect?: boolean;
  isActive?: boolean;
};

/** Exported through the shell barrel; the standalone-shell module renders it as a full-page terminal. */
export default function Shell({
  selectedProject = null,
  selectedSession = null,
  initialCommand = null,
  isPlainShell = false,
  mode,
  onProcessComplete = null,
  minimal = false,
  autoConnect = false,
  isActive = true,
}: ShellProps) {
  const { t } = useTranslation('chat');
  const resolvedMode = resolveShellLaunchMode({
    mode,
    isPlainShell,
    initialCommand,
  });
  const isAgentMode = resolvedMode === 'agent';
  const isInteractiveMode = resolvedMode === 'interactive';
  const shellProvider = isAgentMode
    ? selectedSession?.__provider ?? selectedSession?.provider ?? readSelectedProvider()
    : 'plain-shell';
  const retiredAgent = isRetiredProvider(shellProvider);
  const projectTargetKey = selectedProject?.fullPath || selectedProject?.path || '';

  const shellRootRef = useRef<HTMLDivElement>(null);
  const promptCheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartAfterInitRef = useRef(false);
  const onOutputRef = useRef<(() => void) | null>(null);
  const interactionHandlersRef = useRef<ShellTerminalInteractionHandlers | null>(null);

  // Drives the teardown/recreate cycle when the user explicitly restarts or reopens a terminated shell.
  const [isRestarting, setIsRestarting] = useState(false);
  // Seeded from the claude default permission mode configured in settings; the
  // header toggle only changes this shell's launches, not the chat setting.
  const [bypassPermissions, setBypassPermissions] = useState(
    () => getClaudeSettings().permissionMode === 'bypassPermissions',
  );
  // Holds detected numbered CLI prompt choices in agent mode for quick mobile tap selection.
  const [cliPromptOptions, setCliPromptOptions] = useState<CliPromptOption[] | null>(null);
  // Tracks armed sticky virtual modifiers (Ctrl / Alt) from the TouchBar for the next keystroke.
  const [modifiers, setModifiers] = useState<ShellModifiers>(EMPTY_SHELL_MODIFIERS);
  // Holds the paginated plain-text snapshot when the mobile native-selection Copy overlay is open.
  const [copyOverlaySnapshot, setCopyOverlaySnapshot] =
    useState<ShellCopyBufferSnapshot | null>(null);
  // Stores text emitted via OSC 52 in command/login flows so the user can authorize copying with an explicit tap.
  const [oscClipboardCandidate, setOscClipboardCandidate] = useState<string | null>(null);
  // Holds the resolved HTTP(S) URL tapped inside the terminal on touch devices so the user can open or copy it safely.
  const [activeLinkCandidate, setActiveLinkCandidate] = useState<string | null>(null);

  const modifiersRef = useRef<ShellModifiers>(modifiers);
  const prevKeyboardOpenRef = useRef(false);

  const { keyboardOpen, obscuredBottomPx } = useMobileKeyboard(shellRootRef);

  const {
    terminalContainerRef,
    terminalRef,
    wsRef,
    isConnected,
    isInitialized,
    isConnecting,
    exitState = null,
    isClaudeThemeOutdated,
    showScrollToBottom = false,
    hasUnreadScrollOutput = false,
    inTouchFocusWindow,
    scrollToBottom,
    focusTerminalFromUserGesture,
    blurTerminalInput,
    connectToShell,
    disconnectFromShell,
  } = useShellRuntime({
    selectedProject,
    selectedSession,
    initialCommand,
    mode: resolvedMode,
    bypassPermissions,
    minimal,
    autoConnect: autoConnect && !retiredAgent,
    isRestarting,
    isActive,
    keyboardOpen,
    interactionHandlersRef,
    onProcessComplete,
    onOutputRef,
  });

  const clearModifiers = useCallback(() => {
    modifiersRef.current = EMPTY_SHELL_MODIFIERS;
    setModifiers((prev) =>
      !prev.ctrl && !prev.alt && !prev.shift ? prev : EMPTY_SHELL_MODIFIERS,
    );
  }, []);

  const toggleModifier = useCallback((key: 'ctrl' | 'alt') => {
    setModifiers((prev) => {
      const next: ShellModifiers = {
        ...prev,
        [key]: !prev[key],
      };
      modifiersRef.current = next;
      return next;
    });
  }, []);

  const {
    pendingPaste,
    sendRawInput,
    sendTerminalData,
    requestClipboardPaste,
    handleNativePasteEvent,
    confirmPendingPaste,
    submitManualPaste,
    cancelPendingPaste,
  } = useShellInputGateway({
    wsRef,
    terminalRef,
    projectKey: projectTargetKey,
    mode: resolvedMode,
    isConnected,
    isActive,
    onResetModifiers: clearModifiers,
  });

  const contextResetKey = `${projectTargetKey}::${resolvedMode}::${isConnected ? '1' : '0'}::${isActive ? '1' : '0'}`;
  // Tracks whether this shell target has connected at least once so the pre-connect
  // overlay distinguishes initial manual launch from reconnecting after a disconnect.
  const [hasConnectedOnce, setHasConnectedOnce] = useState(isConnected);
  // Tracks target/connection/visibility transitions so transient modifiers and overlays clear synchronously.
  const [trackedContextKey, setTrackedContextKey] = useState(contextResetKey);
  if (trackedContextKey !== contextResetKey) {
    const [prevProjectKey, prevMode] = trackedContextKey.split('::');
    setTrackedContextKey(contextResetKey);
    if (modifiers.ctrl || modifiers.alt || modifiers.shift) {
      setModifiers(EMPTY_SHELL_MODIFIERS);
    }
    if (!isConnected) {
      if (cliPromptOptions !== null) {
        setCliPromptOptions(null);
      }
      if (oscClipboardCandidate !== null) {
        setOscClipboardCandidate(null);
      }
    }
    if (prevProjectKey !== projectTargetKey || prevMode !== resolvedMode) {
      // Reset unconditionally on target/mode switch so a still-open socket from the
      // previous target does not leak `hasConnectedOnce = true` into the new target.
      if (hasConnectedOnce) {
        setHasConnectedOnce(false);
      }
    } else if (isConnected && !hasConnectedOnce) {
      setHasConnectedOnce(true);
    }
    if (copyOverlaySnapshot !== null && prevProjectKey !== projectTargetKey) {
      setCopyOverlaySnapshot(null);
    }
    if (
      activeLinkCandidate !== null &&
      (prevProjectKey !== projectTargetKey || prevMode !== resolvedMode)
    ) {
      setActiveLinkCandidate(null);
    }
  }

  const openCopyOverlay = useCallback(() => {
    setCopyOverlaySnapshot(readCopyBufferSnapshot(terminalRef.current, 1));
  }, [terminalRef]);

  const handleLoadMoreCopyLines = useCallback(() => {
    setCopyOverlaySnapshot((prev) => {
      const nextPages = (prev?.pages ?? 1) + 1;
      return readCopyBufferSnapshot(terminalRef.current, nextPages);
    });
  }, [terminalRef]);

  const handleCloseCopyOverlay = useCallback(() => {
    setCopyOverlaySnapshot(null);
  }, []);

  const handleCopyAction = useCallback(() => {
    const term = terminalRef.current;
    if (term?.hasSelection()) {
      const selected = term.getSelection();
      if (selected) {
        void copyTextToClipboard(selected);
        term.clearSelection?.();
        return;
      }
    }
    openCopyOverlay();
  }, [openCopyOverlay, terminalRef]);

  useEffect(() => {
    modifiersRef.current = modifiers;
  }, [modifiers]);

  useEffect(() => {
    // If the OS soft keyboard was dismissed via its native collapse key (`⌄`),
    // blur the hidden helper textarea so focus stays synchronized and the next tap re-opens it.
    if (prevKeyboardOpenRef.current && !keyboardOpen) {
      blurTerminalInput?.();
    }
    prevKeyboardOpenRef.current = keyboardOpen;
  }, [blurTerminalInput, keyboardOpen]);

  useEffect(() => {
    if (!isActive) {
      modifiersRef.current = EMPTY_SHELL_MODIFIERS;
      blurTerminalInput?.();
    }
  }, [blurTerminalInput, isActive]);

  useEffect(() => {
    interactionHandlersRef.current = {
      onTerminalData: (data, isComposing, applicationCursorKeysMode) => {
        const currentModifiers = modifiersRef.current;
        const { output, consumedModifiers } = applyModifiersToTerminalData(
          data,
          currentModifiers,
          {
            isComposing,
            applicationCursorKeysMode,
          },
        );
        if (consumedModifiers) {
          clearModifiers();
        }
        sendTerminalData(output);
      },
      onNativePaste: handleNativePasteEvent,
      onLongPressCopy: openCopyOverlay,
      onOscClipboardWrite: (text) => {
        setOscClipboardCandidate(text);
      },
      onTapLink: (url) => {
        setActiveLinkCandidate(url);
      },
      onTapTerminalWithoutLink: () => {
        setActiveLinkCandidate(null);
      },
      onTerminalBlur: (relatedTarget) => {
        if (relatedTarget?.closest('[data-testid="shell-touchbar"]')) {
          return;
        }
        clearModifiers();
      },
    };
  }, [clearModifiers, handleNativePasteEvent, openCopyOverlay, sendTerminalData]);

  // Check xterm.js buffer for CLI prompt patterns (❯ N. label)
  const checkBufferForPrompt = useCallback(() => {
    const term = terminalRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lastContentRow = buf.baseY + buf.cursorY;
    const scanEnd = Math.min(buf.baseY + buf.length - 1, lastContentRow + 10);
    const scanStart = Math.max(0, lastContentRow - PROMPT_BUFFER_SCAN_LINES);
    const lines: string[] = [];
    for (let i = scanStart; i <= scanEnd; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString().trimEnd());
    }

    let footerIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/esc to cancel/i.test(lines[i]) || /enter to select/i.test(lines[i])) {
        footerIdx = i;
        break;
      }
    }

    if (footerIdx === -1) {
      setCliPromptOptions(null);
      return;
    }

    const optMap = new Map<string, string>();
    const optScanStart = Math.max(0, footerIdx - PROMPT_OPTION_SCAN_LINES);
    for (let i = footerIdx - 1; i >= optScanStart; i--) {
      const match = lines[i].match(/^\s*[❯›>]?\s*(\d+)\.\s+(.+)/);
      if (match) {
        const num = match[1];
        const label = match[2].trim();
        if (parseInt(num, 10) <= PROMPT_MAX_OPTIONS && label.length > 0 && !optMap.has(num)) {
          optMap.set(num, label);
        }
      }
    }

    const valid: CliPromptOption[] = [];
    for (let i = 1; i <= optMap.size; i++) {
      if (optMap.has(String(i))) valid.push({ number: String(i), label: optMap.get(String(i))! });
      else break;
    }

    setCliPromptOptions(valid.length >= PROMPT_MIN_OPTIONS ? valid : null);
  }, [terminalRef]);

  const schedulePromptCheck = useCallback(() => {
    if (promptCheckTimer.current) clearTimeout(promptCheckTimer.current);
    promptCheckTimer.current = setTimeout(checkBufferForPrompt, PROMPT_DEBOUNCE_MS);
  }, [checkBufferForPrompt]);

  useEffect(() => {
    onOutputRef.current = isAgentMode ? schedulePromptCheck : null;
  }, [isAgentMode, schedulePromptCheck]);

  useEffect(() => {
    return () => {
      if (promptCheckTimer.current) clearTimeout(promptCheckTimer.current);
      if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isConnected && promptCheckTimer.current) {
      clearTimeout(promptCheckTimer.current);
      promptCheckTimer.current = null;
    }
  }, [isConnected]);

  // Auto-focus on desktop only; mobile/touch viewports open the soft keyboard strictly on user tap or Keyboard button press.
  useEffect(() => {
    if (!isActive || !isInitialized || !isConnected || isTouchCapableEnvironment()) {
      return undefined;
    }

    const focusTerminal = () => {
      terminalRef.current?.focus();
    };

    const animationFrameId = window.requestAnimationFrame(focusTerminal);
    const timeoutId = window.setTimeout(focusTerminal, 0);

    return () => {
      window.cancelAnimationFrame(animationFrameId);
      window.clearTimeout(timeoutId);
    };
  }, [isActive, isConnected, isInitialized, terminalRef]);

  const getApplicationCursorKeysMode = useCallback(() => {
    return Boolean(terminalRef.current?.modes?.applicationCursorKeysMode);
  }, [terminalRef]);

  const isTerminalTextareaFocused = useCallback(() => {
    if (typeof document === 'undefined') {
      return false;
    }
    const term = terminalRef.current;
    const textarea =
      term?.textarea ??
      term?.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea') ??
      null;
    return textarea !== null && document.activeElement === textarea;
  }, [terminalRef]);

  const handleToggleKeyboard = useCallback(() => {
    if (keyboardOpen || isTerminalTextareaFocused()) {
      blurTerminalInput?.();
      return;
    }
    focusTerminalFromUserGesture?.();
  }, [blurTerminalInput, focusTerminalFromUserGesture, isTerminalTextareaFocused, keyboardOpen]);

  const handleRefocusIfKeyboardOpen = useCallback(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const isFinePointer = window.matchMedia?.('(pointer: fine)')?.matches === true;
    if (isFinePointer || keyboardOpen || isTerminalTextareaFocused()) {
      terminalRef.current?.focus?.();
      terminalRef.current?.textarea?.focus({ preventScroll: true });
    }
  }, [isTerminalTextareaFocused, keyboardOpen, terminalRef]);

  const handleSurfaceClick = useCallback(() => {
    if (inTouchFocusWindow?.()) {
      return;
    }
    if (activeLinkCandidate !== null) {
      setActiveLinkCandidate(null);
    }
    if (isTouchCapableEnvironment()) {
      return;
    }
    if (terminalRef.current?.hasSelection()) {
      return;
    }
    terminalRef.current?.focus?.();
  }, [activeLinkCandidate, inTouchFocusWindow, terminalRef]);

  const sessionDisplayName = useMemo(
    () => (selectedSession ? getSessionTitle(selectedSession) : null),
    [selectedSession],
  );
  const sessionDisplayNameShort = useMemo(
    () => (sessionDisplayName ? sessionDisplayName.slice(0, 30) : null),
    [sessionDisplayName],
  );
  const sessionDisplayNameLong = useMemo(
    () => (sessionDisplayName ? sessionDisplayName.slice(0, 50) : null),
    [sessionDisplayName],
  );

  const handleConnectShell = useCallback(() => {
    clearModifiers();
    restartAfterInitRef.current = false;
    connectToShell({ forceRestart: false });
  }, [clearModifiers, connectToShell]);

  const handleRestartShell = useCallback(() => {
    clearModifiers();
    restartAfterInitRef.current = true;
    setIsRestarting(true);
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
    }
    restartTimerRef.current = setTimeout(() => {
      setIsRestarting(false);
      restartTimerRef.current = null;
    }, SHELL_RESTART_DELAY_MS);
  }, [clearModifiers]);

  const providerLabel = getProviderDisplayName(shellProvider);

  const handleToggleBypassPermissions = useCallback(() => {
    setBypassPermissions((enabled) => !enabled);
    if (isConnected) {
      handleRestartShell();
    }
  }, [handleRestartShell, isConnected]);

  const handleDisconnectShell = useCallback(() => {
    clearModifiers();
    restartAfterInitRef.current = false;
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    setIsRestarting(false);
    disconnectFromShell({ suppressAutoConnect: true });
  }, [clearModifiers, disconnectFromShell]);

  useEffect(() => {
    if (
      !restartAfterInitRef.current ||
      isRestarting ||
      !isInitialized ||
      isConnected ||
      isConnecting
    ) {
      return;
    }

    restartAfterInitRef.current = false;
    connectToShell({ forceRestart: true });
  }, [connectToShell, isConnected, isConnecting, isInitialized, isRestarting]);

  if (retiredAgent) {
    return <ShellEmptyState title="Cursor Agent" description={t(selectedSession ? 'retired.history' : 'retired.selection')} />;
  }

  if (!selectedProject) {
    return (
      <ShellEmptyState
        title={t('shell.selectProject.title')}
        description={t('shell.selectProject.description')}
      />
    );
  }

  const rootKeyboardPaddingStyle =
    obscuredBottomPx > 0 ? { paddingBottom: `${obscuredBottomPx}px` } : undefined;

  const renderFloatingTerminalControls = () => (
    <>
      {showScrollToBottom && (
        <button
          type="button"
          tabIndex={-1}
          data-testid="shell-scroll-to-bottom"
          aria-label={t('shell.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            scrollToBottom?.();
          }}
          className="absolute bottom-2.5 right-2.5 z-20 flex h-9 w-9 items-center justify-center rounded-full border border-border bg-card/90 text-foreground shadow-lg backdrop-blur-sm transition-opacity hover:bg-card md:bottom-3 md:right-3 md:h-10 md:w-10"
        >
          <ArrowDown className="h-4 w-4" aria-hidden="true" />
          {hasUnreadScrollOutput && (
            <span
              data-testid="shell-scroll-unread-dot"
              aria-hidden="true"
              className="absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full bg-blue-500 ring-2 ring-card"
            />
          )}
        </button>
      )}

      {oscClipboardCandidate && (
        <div
          role="status"
          data-testid="shell-osc-clipboard-banner"
          className="absolute inset-x-2.5 top-2 z-20 flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-card/95 px-2.5 py-1.5 shadow-sm backdrop-blur-sm sm:inset-x-3.5"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-foreground">
            <ClipboardCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="shrink-0">
              {t('shell.oscClipboard.prompt', {
                defaultValue: 'Terminal requested to copy text',
              })}
            </span>
            <code
              data-testid="shell-osc-clipboard-preview"
              className="max-w-[240px] truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
            >
              {formatOscClipboardPreview(oscClipboardCandidate)}
            </code>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="shell-osc-clipboard-approve"
              onClick={() => {
                const candidate = oscClipboardCandidate;
                setOscClipboardCandidate(null);
                if (candidate) {
                  void copyTextToClipboard(candidate);
                }
              }}
              className="inline-flex h-7 items-center whitespace-nowrap rounded border border-primary bg-primary px-2.5 text-[11px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('shell.oscClipboard.copy', { defaultValue: 'Copy' })}
            </button>
            <button
              type="button"
              data-testid="shell-osc-clipboard-dismiss"
              aria-label={t('shell.oscClipboard.dismiss', { defaultValue: 'Dismiss' })}
              onClick={() => setOscClipboardCandidate(null)}
              className="flex h-7 w-7 items-center justify-center rounded border border-border/80 bg-background/80 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {activeLinkCandidate && (
        <ShellLinkActionBar
          url={activeLinkCandidate}
          onClose={() => setActiveLinkCandidate(null)}
        />
      )}

      {copyOverlaySnapshot && (
        <ShellCopyOverlay
          snapshot={copyOverlaySnapshot}
          onLoadMore={handleLoadMoreCopyLines}
          onClose={handleCloseCopyOverlay}
        />
      )}
    </>
  );

  const renderTouchBarAndModals = (isMinimalBar: boolean) => (
    <>
      <ShellTouchBar
        isConnected={isConnected}
        minimal={isMinimalBar}
        modifiers={modifiers}
        keyboardOpen={keyboardOpen}
        getApplicationCursorKeysMode={getApplicationCursorKeysMode}
        onToggleModifier={toggleModifier}
        onClearModifiers={clearModifiers}
        onSendSequence={(seq) => {
          sendRawInput(seq);
        }}
        onCopy={handleCopyAction}
        onPaste={() => {
          void requestClipboardPaste();
        }}
        onToggleKeyboard={handleToggleKeyboard}
        onRefocusIfKeyboardOpen={handleRefocusIfKeyboardOpen}
      />

      {pendingPaste && (
        <ShellPasteModal
          pendingPaste={pendingPaste}
          onConfirm={() => {
            confirmPendingPaste();
          }}
          onSubmitManual={(manualText) => {
            submitManualPaste(manualText);
          }}
          onCancel={cancelPendingPaste}
        />
      )}
    </>
  );

  if (minimal) {
    return (
      <div
        ref={shellRootRef}
        className="flex h-full w-full flex-col bg-card"
        style={rootKeyboardPaddingStyle}
      >
        <div
          className="relative min-h-0 flex-1 overflow-hidden"
          onClick={handleSurfaceClick}
        >
          <ShellMinimalView terminalContainerRef={terminalContainerRef} />
          {renderFloatingTerminalControls()}
        </div>
        {renderTouchBarAndModals(true)}
      </div>
    );
  }

  const readyDescription = isInteractiveMode
    ? t('shell.openInteractive', {
        projectName: selectedProject.displayName,
        defaultValue: 'Open interactive shell in {{projectName}}',
      })
    : resolvedMode === 'command'
      ? t('shell.runCommand', {
          command: initialCommand || t('shell.defaultCommand'),
          projectName: selectedProject.displayName,
        })
      : selectedSession
        ? t('shell.resumeSession', { displayName: sessionDisplayNameLong })
        : t('shell.startSession', { provider: providerLabel });

  const connectingDescription = isInteractiveMode
    ? t('shell.connectingInteractive', {
        projectName: selectedProject.displayName,
        defaultValue: 'Starting interactive shell in {{projectName}}',
      })
    : resolvedMode === 'command'
      ? t('shell.runCommand', {
          command: initialCommand || t('shell.defaultCommand'),
          projectName: selectedProject.displayName,
        })
      : t('shell.startCli', {
          projectName: selectedProject.displayName,
          provider: providerLabel,
        });

  const hasExited = exitState !== null && isInitialized && !isConnecting && !isConnected;
  const overlayMode = !isInitialized
    ? 'loading'
    : isConnecting
      ? 'connecting'
      : !isConnected && !hasExited
        ? 'connect'
        : null;
  const overlayDescription =
    overlayMode === 'connecting' ? connectingDescription : readyDescription;
  const isReconnect = hasConnectedOnce;
  const connectLabel =
    isInteractiveMode && !isReconnect
      ? t('shell.actions.openTerminal', { defaultValue: 'Connect Terminal' })
      : t('shell.actions.connect');
  const connectTitle =
    isInteractiveMode && !isReconnect
      ? t('shell.actions.openTerminalTitle', { defaultValue: 'Connect to terminal' })
      : t('shell.actions.connectTitle');
  const headerStatusText = isInteractiveMode
    ? selectedProject.displayName
    : t('shell.status.newSession');

  return (
    <div
      ref={shellRootRef}
      className="flex h-full w-full flex-col bg-card"
      style={rootKeyboardPaddingStyle}
    >
      <ShellHeader
        isConnected={isConnected}
        isInitialized={isInitialized}
        isRestarting={isRestarting}
        hasSession={isAgentMode && Boolean(selectedSession)}
        sessionDisplayNameShort={isAgentMode ? sessionDisplayNameShort : null}
        onDisconnect={handleDisconnectShell}
        onRestart={handleRestartShell}
        statusNewSessionText={headerStatusText}
        statusInitializingText={t('shell.status.initializing')}
        statusRestartingText={t('shell.status.restarting')}
        showThemeRestartHint={isAgentMode && isClaudeThemeOutdated}
        themeRestartHintText={t('shell.status.themeRestartHint')}
        disconnectLabel={t('shell.actions.disconnect')}
        disconnectTitle={t('shell.actions.disconnectTitle')}
        restartLabel={t('shell.actions.restart')}
        restartTitle={t('shell.actions.restartTitle')}
        disableRestart={isRestarting || !isInitialized}
        showBypassToggle={isAgentMode && shellProvider === 'claude'}
        bypassEnabled={bypassPermissions}
        onToggleBypass={handleToggleBypassPermissions}
        bypassLabel={t('shell.actions.bypass')}
        bypassTitle={t(
          bypassPermissions ? 'shell.actions.bypassOnTitle' : 'shell.actions.bypassOffTitle',
        )}
        collapsedOnMobile={keyboardOpen}
      />

      <div
        className="relative min-h-0 flex-1 overflow-hidden px-1.5 py-0.5 md:p-2"
        onClick={handleSurfaceClick}
      >
        <div
          ref={terminalContainerRef}
          className="h-full w-full select-none focus:outline-none"
          style={{ outline: 'none', touchAction: 'none', WebkitTouchCallout: 'none' }}
        />

        {overlayMode && (
          <ShellConnectionOverlay
            mode={overlayMode}
            isReconnect={isReconnect}
            description={overlayDescription}
            loadingLabel={t('shell.loading')}
            connectLabel={connectLabel}
            connectTitle={connectTitle}
            connectingLabel={t('shell.connecting')}
            onConnect={handleConnectShell}
          />
        )}

        {hasExited && (
          <div
            role="status"
            data-testid="shell-exited-banner"
            className="absolute inset-x-3 bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card/95 px-4 py-2.5 shadow-lg backdrop-blur-sm"
          >
            <span className="text-xs font-medium text-muted-foreground">
              {t('shell.status.exited', {
                code: exitState.exitCode,
                defaultValue: 'Shell exited (code {{code}})',
              })}
            </span>
            <button
              type="button"
              onClick={handleRestartShell}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 active:bg-emerald-700"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('shell.actions.reopen', { defaultValue: 'Reopen Shell' })}</span>
            </button>
          </div>
        )}

        {isAgentMode && cliPromptOptions && isConnected && (
          <div
            className="absolute inset-x-0 bottom-0 z-10 border-t border-border bg-card/95 px-3 py-2 backdrop-blur-sm md:hidden"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="flex flex-wrap items-center gap-2">
              {cliPromptOptions.map((opt) => (
                <button
                  type="button"
                  key={opt.number}
                  onClick={() => {
                    sendRawInput(opt.number);
                    setCliPromptOptions(null);
                  }}
                  className="max-w-36 truncate rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
                  title={`${opt.number}. ${opt.label}`}
                >
                  {opt.number}. {opt.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  sendRawInput('\x1b');
                  setCliPromptOptions(null);
                }}
                className="rounded border border-border bg-muted px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
              >
                Esc
              </button>
            </div>
          </div>
        )}

        {renderFloatingTerminalControls()}
      </div>

      {renderTouchBarAndModals(false)}
    </div>
  );
}
