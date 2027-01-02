/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Sources:
 *   - src/frontend/src/hooks/useXTerm.ts
 *   - src/frontend/src/components/TerminalPane/TerminalPane.tsx
 *   - src/frontend/src/hooks/useTerminalSocket.ts (resize coalescing)
 *
 * Local adaptations for CloudCLI:
 *   - Preserves CloudCLI light/dark WCAG contrast palettes and `/shell` WebSocket transport.
 *   - Removed implicit selection-to-clipboard writes and document-level image upload paste listeners.
 *   - Blocked OSC 52 clipboard read queries (`readText` always returns `''`) and gated OSC 52 writes behind explicit user authorization.
 *   - Persists pinch-to-zoom font size via CloudCLI `userSettings.ts` (`terminalFontSize`).
 *
 * MIT License
 * Copyright (c) 2025 TermBeam Contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { ClipboardAddon, type IClipboardProvider } from '@xterm/addon-clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import type { ITerminalOptions } from '@xterm/xterm';

import { createSafeOscClipboardProvider } from '@/modules/shell/utils/shellKeyEncoding';
import { openTerminalLinkSafely } from '@/modules/shell/utils/shellTerminalLinks';
import {
  clampTerminalFontSize,
  fitSmallTouchTerminalCellGrid,
  installShellTouchAndScrollController,
  isSmallTouchScreen,
} from '@/modules/shell/utils/shellTouchScrollController';
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import { ensureXtermFocusStyles } from '@/modules/shell/utils/terminalStyles';
import { DEFAULT_TERMINAL_FONT_SIZE, TERMINAL_INIT_DELAY_MS } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  Project,
  ShellLaunchMode,
  ShellTerminalInteractionHandlers,
  ShellTouchScrollController,
} from '@/shared/types';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';
import { copyTextToClipboard, isTouchCapableEnvironment } from '@/shared/utils';

const RESIZE_OBSERVER_DEBOUNCE_MS = 120;
const WINDOW_RESIZE_DEBOUNCE_MS = 100;
const ORIENTATION_RESIZE_DEBOUNCE_MS = 150;
const KEYBOARD_OPEN_FIT_DELAY_MS = 320;
const KEYBOARD_CLOSE_FIT_DELAY_MS = 32;

function readStoredTerminalFontSize(): number {
  return clampTerminalFontSize(readUserPreference('terminalFontSize', DEFAULT_TERMINAL_FONT_SIZE));
}

const TERMINAL_OPTIONS: ITerminalOptions = {
  cursorBlink: true,
  fontSize: DEFAULT_TERMINAL_FONT_SIZE,
  fontFamily: 'Menlo, Monaco, "Courier New", monospace',
  allowProposedApi: true,
  allowTransparency: false,
  convertEol: true,
  scrollback: 10000,
  tabStopWidth: 4,
  windowsMode: false,
  macOptionIsMeta: true,
  macOptionClickForcesSelection: true,
};

// The options that follow the app's light/dark theme. They are applied when the
// terminal is created and re-applied to the open terminal on every toggle, so the
// pty behind it keeps running. xterm answers OSC 10/11 colour queries from
// `theme`, which is what TUIs that probe the terminal at startup read.
type TerminalColorOptions = Pick<ITerminalOptions, 'theme' | 'minimumContrastRatio'>;

const DARK_TERMINAL_COLORS: TerminalColorOptions = {
  minimumContrastRatio: 1,
  theme: {
    background: '#1e1e1e',
    foreground: '#d4d4d4',
    cursor: '#ffffff',
    cursorAccent: '#1e1e1e',
    selectionBackground: '#264f78',
    selectionForeground: '#ffffff',
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#ffffff',
    extendedAnsi: [
      '#000000',
      '#800000',
      '#008000',
      '#808000',
      '#000080',
      '#800080',
      '#008080',
      '#c0c0c0',
      '#808080',
      '#ff0000',
      '#00ff00',
      '#ffff00',
      '#0000ff',
      '#ff00ff',
      '#00ffff',
      '#ffffff',
    ],
  },
};

const LIGHT_TERMINAL_COLORS: TerminalColorOptions = {
  minimumContrastRatio: 4.5,
  theme: {
    background: '#ffffff',
    foreground: '#1f2328',
    cursor: '#1f2328',
    cursorAccent: '#ffffff',
    selectionBackground: '#add6ff',
    selectionForeground: '#1f2328',
    black: '#24292f',
    red: '#cf222e',
    green: '#116329',
    yellow: '#9a6700',
    blue: '#0969da',
    magenta: '#8250df',
    cyan: '#1b7c83',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#1a7f37',
    brightYellow: '#7d4e00',
    brightBlue: '#0550ae',
    brightMagenta: '#6639ba',
    brightCyan: '#0e6d73',
    brightWhite: '#8c959f',
  },
};

// The addon's published typings declare `(provider?)`, while runtime takes `(base64?, provider?)`.
const ClipboardAddonCtor = ClipboardAddon as unknown as new (
  base64?: unknown,
  provider?: IClipboardProvider,
) => ClipboardAddon;

type UseShellTerminalOptions = {
  terminalContainerRef: RefObject<HTMLDivElement>;
  terminalRef: MutableRefObject<Terminal | null>;
  fitAddonRef: MutableRefObject<FitAddon | null>;
  wsRef: MutableRefObject<WebSocket | null>;
  selectedProject: Project | null | undefined;
  minimal: boolean;
  isRestarting: boolean;
  isActive?: boolean;
  mode?: ShellLaunchMode;
  keyboardOpen?: boolean;
  interactionHandlersRef?: MutableRefObject<ShellTerminalInteractionHandlers | null>;
  closeSocket: () => void;
};

type UseShellTerminalResult = {
  isInitialized: boolean;
  fontSize: number;
  showScrollToBottom: boolean;
  hasUnreadScrollOutput: boolean;
  inTouchFocusWindow: () => boolean;
  clearTerminalScreen: () => void;
  disposeTerminal: () => void;
  fitTerminal: () => void;
  scrollToBottom: () => void;
  focusTerminalFromUserGesture: () => void;
  blurTerminalInput: () => void;
  notifyTerminalOutput: () => void;
};

export function useShellTerminal({
  terminalContainerRef,
  terminalRef,
  fitAddonRef,
  wsRef,
  selectedProject,
  minimal,
  isRestarting,
  isActive = true,
  mode = 'agent',
  keyboardOpen = false,
  interactionHandlersRef,
  closeSocket,
}: UseShellTerminalOptions): UseShellTerminalResult {
  const { isDarkMode } = useTheme();
  // Tracks whether xterm has finished opening on its DOM container so connection hooks wait for valid geometry.
  const [isInitialized, setIsInitialized] = useState(false);
  // Mirrors the active terminal font size in CSS pixels (seeded from and persisted to userSettings).
  const [fontSize, setFontSize] = useState<number>(readStoredTerminalFontSize);
  // Controls visibility of the floating scroll-to-bottom button when the user scrolls up into history.
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // Highlights the scroll-to-bottom button when new PTY output arrives while the viewport is scrolled up.
  const [hasUnreadScrollOutput, setHasUnreadScrollOutput] = useState(false);

  const isDarkModeRef = useRef(isDarkMode);
  const isActiveRef = useRef(isActive);
  const modeRef = useRef<ShellLaunchMode>(mode);
  const fontSizeRef = useRef(fontSize);
  const isComposingRef = useRef(false);
  const touchScrollControllerRef = useRef<ShellTouchScrollController | null>(null);
  const lastSentResizeRef = useRef<{ socket: WebSocket | null; cols: number; rows: number }>({
    socket: null,
    cols: 0,
    rows: 0,
  });

  const selectedProjectKey = selectedProject?.fullPath || selectedProject?.path || '';
  const hasSelectedProject = Boolean(selectedProject);

  useEffect(() => {
    isActiveRef.current = isActive;
    modeRef.current = mode;
    fontSizeRef.current = fontSize;
  }, [fontSize, isActive, mode]);

  useEffect(() => {
    ensureXtermFocusStyles();
  }, []);

  useEffect(() => {
    return subscribeToUserPreferences(() => {
      const stored = readStoredTerminalFontSize();
      setFontSize((prev) => (prev === stored ? prev : stored));
    });
  }, []);

  const inTouchFocusWindow = useCallback(() => {
    return touchScrollControllerRef.current?.inTouchFocusWindow() ?? false;
  }, []);

  const fitTerminal = useCallback(() => {
    const currentTerminal = terminalRef.current;
    const currentFitAddon = fitAddonRef.current;
    const container = terminalContainerRef.current;
    if (!currentTerminal || !currentFitAddon) {
      return;
    }
    if (
      container &&
      container.isConnected &&
      (container.clientWidth === 0 || container.clientHeight === 0) &&
      container.offsetParent === null &&
      container.closest('.hidden') !== null
    ) {
      return;
    }

    try {
      if (!fitSmallTouchTerminalCellGrid(currentTerminal)) {
        currentFitAddon.fit();
      }

      const activeSocket = wsRef.current;
      const cols = currentTerminal.cols;
      const rows = currentTerminal.rows;
      if (
        activeSocket &&
        activeSocket.readyState === WebSocket.OPEN &&
        cols > 0 &&
        rows > 0 &&
        (lastSentResizeRef.current.socket !== activeSocket ||
          lastSentResizeRef.current.cols !== cols ||
          lastSentResizeRef.current.rows !== rows)
      ) {
        const sent = sendSocketMessage(activeSocket, {
          type: 'resize',
          cols,
          rows,
        });
        if (sent) {
          lastSentResizeRef.current = { socket: activeSocket, cols, rows };
        }
      }
    } catch (error) {
      console.warn('[Shell] Failed to fit or send terminal resize:', error);
    }
  }, [fitAddonRef, terminalContainerRef, terminalRef, wsRef]);

  const clearTerminalScreen = useCallback(() => {
    if (!terminalRef.current) {
      return;
    }
    terminalRef.current.clear();
    terminalRef.current.write('\x1b[2J\x1b[H');
  }, [terminalRef]);

  const disposeTerminal = useCallback(() => {
    touchScrollControllerRef.current?.dispose();
    touchScrollControllerRef.current = null;
    if (terminalRef.current) {
      terminalRef.current.dispose();
      terminalRef.current = null;
    }
    fitAddonRef.current = null;
    lastSentResizeRef.current = { socket: null, cols: 0, rows: 0 };
    setShowScrollToBottom(false);
    setHasUnreadScrollOutput(false);
    setIsInitialized(false);
  }, [fitAddonRef, terminalRef]);

  const scrollToBottom = useCallback(() => {
    touchScrollControllerRef.current?.scrollToBottom();
  }, []);

  const focusTerminalFromUserGesture = useCallback(() => {
    const term = terminalRef.current;
    if (!term) {
      return;
    }
    touchScrollControllerRef.current?.recordUserTouchFocus();
    term.focus?.();
    const textarea =
      term.textarea ??
      term.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea') ??
      null;
    textarea?.focus({ preventScroll: true });
  }, [terminalRef]);

  const blurTerminalInput = useCallback(() => {
    const term = terminalRef.current;
    const textarea =
      term?.textarea ??
      term?.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea') ??
      null;
    textarea?.blur();
  }, [terminalRef]);

  const notifyTerminalOutput = useCallback(() => {
    touchScrollControllerRef.current?.notifyOutputReceived();
  }, []);

  useEffect(() => {
    const terminalContainer = terminalContainerRef.current;
    if (!terminalContainer || !hasSelectedProject || isRestarting || terminalRef.current) {
      return undefined;
    }

    terminalContainer.classList.add('shell-terminal-surface');

    let nextTerminal: Terminal;
    const handleDesktopTerminalLink = (_event: MouseEvent, uri: string) => {
      if (nextTerminal?.hasSelection()) {
        return;
      }
      openTerminalLinkSafely(uri);
    };

    nextTerminal = new Terminal({
      ...TERMINAL_OPTIONS,
      fontSize: fontSizeRef.current,
      ...(isDarkModeRef.current ? DARK_TERMINAL_COLORS : LIGHT_TERMINAL_COLORS),
      linkHandler: {
        activate: handleDesktopTerminalLink,
      },
    });
    terminalRef.current = nextTerminal;

    const nextFitAddon = new FitAddon();
    fitAddonRef.current = nextFitAddon;
    nextTerminal.loadAddon(nextFitAddon);

    const oscProvider = createSafeOscClipboardProvider({
      getMode: () => modeRef.current,
      onAuthorizedWriteCandidate: (text) => {
        interactionHandlersRef?.current?.onOscClipboardWrite?.(text);
      },
    });
    nextTerminal.loadAddon(new ClipboardAddonCtor(undefined, oscProvider));

    if (!minimal) {
      nextTerminal.loadAddon(new WebLinksAddon(handleDesktopTerminalLink));
    }

    if (!isSmallTouchScreen()) {
      try {
        nextTerminal.loadAddon(new WebglAddon());
      } catch {
        console.warn('[Shell] WebGL renderer unavailable, using DOM/Canvas fallback');
      }
    }

    nextTerminal.open(terminalContainer);
    isComposingRef.current = false;

    const helperTextarea =
      nextTerminal.textarea ??
      terminalContainer.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea') ??
      null;

    const handleCompositionStart = () => {
      isComposingRef.current = true;
    };
    const handleCompositionEnd = () => {
      isComposingRef.current = false;
    };
    const handleTextareaBlur = (event: FocusEvent) => {
      isComposingRef.current = false;
      interactionHandlersRef?.current?.onTerminalBlur?.(
        (event.relatedTarget as HTMLElement | null) ?? null,
      );
    };

    helperTextarea?.addEventListener('compositionstart', handleCompositionStart);
    helperTextarea?.addEventListener('compositionend', handleCompositionEnd);
    helperTextarea?.addEventListener('blur', handleTextareaBlur);

    let wasAltScreen = false;
    const bufferChangeSub = nextTerminal.buffer?.onBufferChange?.((buf) => {
      const isAlt = buf.type === 'alternate';
      if (wasAltScreen && !isAlt && isActiveRef.current) {
        const shouldRestore =
          !isTouchCapableEnvironment() ||
          (!inTouchFocusWindow() && document.activeElement === helperTextarea);
        if (shouldRestore) {
          window.requestAnimationFrame(() => {
            nextTerminal.focus?.();
            helperTextarea?.focus({ preventScroll: true });
          });
        }
      }
      wasAltScreen = isAlt;
    });

    const copyTerminalSelection = async () => {
      const selection = nextTerminal.getSelection();
      if (!selection) {
        return false;
      }
      return copyTextToClipboard(selection);
    };

    const handleTerminalCopy = (event: ClipboardEvent) => {
      if (!nextTerminal.hasSelection()) {
        return;
      }
      const selection = nextTerminal.getSelection();
      if (!selection) {
        return;
      }
      event.preventDefault();
      if (event.clipboardData) {
        event.clipboardData.setData('text/plain', selection);
        return;
      }
      void copyTextToClipboard(selection);
    };

    const handleTerminalPaste = (event: ClipboardEvent) => {
      if (interactionHandlersRef?.current?.onNativePaste) {
        interactionHandlersRef.current.onNativePaste(event);
      }
    };

    terminalContainer.addEventListener('copy', handleTerminalCopy);
    terminalContainer.addEventListener('paste', handleTerminalPaste, true);

    nextTerminal.attachCustomKeyEventHandler((event) => {
      if (isComposingRef.current || event.isComposing) {
        return true;
      }

      if (
        event.type === 'keydown' &&
        (event.ctrlKey || event.metaKey) &&
        event.key?.toLowerCase() === 'c' &&
        nextTerminal.hasSelection()
      ) {
        event.preventDefault();
        event.stopPropagation();
        void copyTerminalSelection();
        return false;
      }

      if (
        event.type === 'keydown' &&
        (event.ctrlKey || event.metaKey) &&
        event.key?.toLowerCase() === 'v'
      ) {
        return false;
      }

      return true;
    });

    const touchScrollController = installShellTouchAndScrollController({
      terminalContainer,
      terminal: nextTerminal,
      helperTextarea,
      getFontSize: () => fontSizeRef.current,
      onPinchFontSize: (nextSize) => {
        if (nextSize === fontSizeRef.current) {
          return;
        }
        fontSizeRef.current = nextSize;
        setFontSize(nextSize);
        writeUserPreference('terminalFontSize', nextSize);
        nextTerminal.options.fontSize = nextSize;
        fitTerminal();
      },
      onLongPressCopy: () => {
        interactionHandlersRef?.current?.onLongPressCopy?.();
      },
      onTapLink: (url) => {
        interactionHandlersRef?.current?.onTapLink?.(url);
      },
      onTapTerminalWithoutLink: () => {
        interactionHandlersRef?.current?.onTapTerminalWithoutLink?.();
      },
      onScrollUiChange: ({ showScrollToBottom: nextShow, clearUnread, markUnread }) => {
        setShowScrollToBottom(nextShow);
        if (clearUnread) {
          setHasUnreadScrollOutput(false);
        } else if (markUnread) {
          setHasUnreadScrollOutput(true);
        }
      },
    });
    touchScrollControllerRef.current = touchScrollController;

    const initTimer = window.setTimeout(() => {
      if (!fitAddonRef.current || !terminalRef.current) {
        return;
      }
      fitTerminal();
      if (minimal && !isTouchCapableEnvironment()) {
        terminalRef.current.focus?.();
      }
    }, TERMINAL_INIT_DELAY_MS);

    setIsInitialized(true);

    const dataSubscription = nextTerminal.onData((data) => {
      const dataHandler = interactionHandlersRef?.current?.onTerminalData;
      if (dataHandler) {
        dataHandler(
          data,
          isComposingRef.current,
          Boolean(nextTerminal.modes?.applicationCursorKeysMode),
        );
        return;
      }
      sendSocketMessage(wsRef.current, {
        type: 'input',
        data,
      });
    });

    let roTimer: ReturnType<typeof setTimeout> | null = null;
    let prevRoWidth = 0;
    let prevRoHeight = 0;
    const resizeObserver = new ResizeObserver((entries) => {
      if (!isActiveRef.current) {
        return;
      }
      const entry = entries?.[0];
      if (entry?.contentRect) {
        const w = Math.round(entry.contentRect.width);
        const h = Math.round(entry.contentRect.height);
        if (w === 0 || h === 0) {
          return;
        }
        if (Math.abs(w - prevRoWidth) <= 1 && Math.abs(h - prevRoHeight) <= 1) {
          return;
        }
        prevRoWidth = w;
        prevRoHeight = h;
      }

      if (roTimer !== null) {
        clearTimeout(roTimer);
      }
      roTimer = setTimeout(() => {
        roTimer = null;
        if (!isActiveRef.current) {
          return;
        }
        fitTerminal();
      }, RESIZE_OBSERVER_DEBOUNCE_MS);
    });
    resizeObserver.observe(terminalContainer);

    let winResizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onWindowResize = () => {
      if (!isActiveRef.current) {
        return;
      }
      if (winResizeTimer !== null) {
        clearTimeout(winResizeTimer);
      }
      winResizeTimer = setTimeout(() => {
        winResizeTimer = null;
        fitTerminal();
      }, WINDOW_RESIZE_DEBOUNCE_MS);
    };
    window.addEventListener('resize', onWindowResize);

    let orientationTimer: ReturnType<typeof setTimeout> | null = null;
    const orientation = window.screen?.orientation;
    const onOrientationChange = () => {
      if (!isActiveRef.current) {
        return;
      }
      if (orientationTimer !== null) {
        clearTimeout(orientationTimer);
      }
      orientationTimer = setTimeout(() => {
        orientationTimer = null;
        fitTerminal();
      }, ORIENTATION_RESIZE_DEBOUNCE_MS);
    };
    orientation?.addEventListener?.('change', onOrientationChange);

    return () => {
      window.clearTimeout(initTimer);
      if (roTimer !== null) clearTimeout(roTimer);
      if (winResizeTimer !== null) clearTimeout(winResizeTimer);
      if (orientationTimer !== null) clearTimeout(orientationTimer);

      touchScrollController.dispose();
      if (touchScrollControllerRef.current === touchScrollController) {
        touchScrollControllerRef.current = null;
      }

      helperTextarea?.removeEventListener('compositionstart', handleCompositionStart);
      helperTextarea?.removeEventListener('compositionend', handleCompositionEnd);
      helperTextarea?.removeEventListener('blur', handleTextareaBlur);
      terminalContainer.removeEventListener('copy', handleTerminalCopy);
      terminalContainer.removeEventListener('paste', handleTerminalPaste, true);
      window.removeEventListener('resize', onWindowResize);
      orientation?.removeEventListener?.('change', onOrientationChange);

      bufferChangeSub?.dispose?.();
      resizeObserver.disconnect();
      dataSubscription.dispose();
      closeSocket();
      disposeTerminal();
    };
  }, [
    closeSocket,
    disposeTerminal,
    fitAddonRef,
    fitTerminal,
    hasSelectedProject,
    inTouchFocusWindow,
    interactionHandlersRef,
    isRestarting,
    minimal,
    selectedProjectKey,
    terminalContainerRef,
    terminalRef,
    wsRef,
  ]);

  useEffect(() => {
    isDarkModeRef.current = isDarkMode;
    const currentTerminal = terminalRef.current;
    if (!currentTerminal) {
      return;
    }
    const colors = isDarkMode ? DARK_TERMINAL_COLORS : LIGHT_TERMINAL_COLORS;
    currentTerminal.options.theme = colors.theme;
    currentTerminal.options.minimumContrastRatio = colors.minimumContrastRatio;
  }, [isDarkMode, terminalRef]);

  useEffect(() => {
    const currentTerminal = terminalRef.current;
    if (!currentTerminal || !isInitialized) {
      return;
    }
    if (currentTerminal.options.fontSize !== fontSize) {
      currentTerminal.options.fontSize = fontSize;
      fitTerminal();
    }
  }, [fitTerminal, fontSize, isInitialized, terminalRef]);

  useEffect(() => {
    const currentTerminal = terminalRef.current;
    if (!currentTerminal || !isInitialized || !isActive) {
      return undefined;
    }
    const delayMs = keyboardOpen ? KEYBOARD_OPEN_FIT_DELAY_MS : KEYBOARD_CLOSE_FIT_DELAY_MS;
    const timer = window.setTimeout(() => {
      fitTerminal();
      if (currentTerminal.rows > 0) {
        currentTerminal.refresh?.(0, currentTerminal.rows - 1);
      }
      if (keyboardOpen && (touchScrollControllerRef.current?.isAtBottom() ?? true)) {
        currentTerminal.scrollToBottom?.();
      }
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [fitTerminal, isActive, isInitialized, keyboardOpen, terminalRef]);

  useEffect(() => {
    if (!isActive || !isInitialized) {
      return;
    }
    fitTerminal();
  }, [fitTerminal, isActive, isInitialized]);

  return {
    isInitialized,
    fontSize,
    showScrollToBottom,
    hasUnreadScrollOutput,
    inTouchFocusWindow,
    clearTerminalScreen,
    disposeTerminal,
    fitTerminal,
    scrollToBottom,
    focusTerminalFromUserGesture,
    blurTerminalInput,
    notifyTerminalOutput,
  };
}
