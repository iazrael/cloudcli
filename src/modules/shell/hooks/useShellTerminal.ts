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
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import { ensureXtermFocusStyles } from '@/modules/shell/utils/terminalStyles';
import { TERMINAL_INIT_DELAY_MS } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  Project,
  ShellLaunchMode,
  ShellTerminalInteractionHandlers,
} from '@/shared/types';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';
import { copyTextToClipboard, isTouchCapableEnvironment } from '@/shared/utils';

const DEFAULT_TERMINAL_FONT_SIZE = 14;
const MIN_TERMINAL_FONT_SIZE = 8;
const MAX_TERMINAL_FONT_SIZE = 32;

const RESIZE_OBSERVER_DEBOUNCE_MS = 120;
const WINDOW_RESIZE_DEBOUNCE_MS = 100;
const ORIENTATION_RESIZE_DEBOUNCE_MS = 150;
const KEYBOARD_OPEN_FIT_DELAY_MS = 320;
const KEYBOARD_CLOSE_FIT_DELAY_MS = 32;
const TOUCH_FOCUS_GUARD_MS = 700;
const TAP_THRESHOLD_PX = 10;
const SCROLL_CLAIM_PX = 4;
const LONG_PRESS_MOVE_LIMIT_PX = 8;
const LONG_PRESS_DELAY_MS = 550;
const PINCH_ZOOM_THROTTLE_MS = 50;
const SCROLL_CHECK_THROTTLE_MS = 80;

function clampFontSize(raw: unknown): number {
  const num =
    typeof raw === 'number' && Number.isFinite(raw)
      ? Math.round(raw)
      : DEFAULT_TERMINAL_FONT_SIZE;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, num));
}

function readStoredTerminalFontSize(): number {
  return clampFontSize(readUserPreference('terminalFontSize', DEFAULT_TERMINAL_FONT_SIZE));
}

function isSmallTouchScreen(): boolean {
  return isTouchCapableEnvironment() && typeof window !== 'undefined' && window.innerWidth < 768;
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

type TerminalWithCore = Terminal & {
  _core?: {
    _renderService?: {
      clear?: () => void;
      dimensions?: {
        css?: {
          cell?: {
            width?: number;
            height?: number;
          };
        };
      };
    };
  };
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
  const lastTouchFocusAtRef = useRef(0);
  const wasAtBottomRef = useRef(true);
  const programmaticScrollRef = useRef(false);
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
    return (
      isTouchCapableEnvironment() &&
      Date.now() - lastTouchFocusAtRef.current < TOUCH_FOCUS_GUARD_MS
    );
  }, []);

  const fitTerminal = useCallback(() => {
    const currentTerminal = terminalRef.current as TerminalWithCore | null;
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
      let didCustomMobileFit = false;
      if (isSmallTouchScreen()) {
        const core = currentTerminal._core;
        const cell = core?._renderService?.dimensions?.css?.cell;
        const el = currentTerminal.element;
        if (cell && cell.width && cell.height && el?.parentElement) {
          const parentStyle = window.getComputedStyle(el.parentElement);
          const parentH = Number.parseInt(parentStyle.height, 10);
          const parentW = Math.max(0, Number.parseInt(parentStyle.width, 10));
          const elStyle = window.getComputedStyle(el);
          const availH =
            parentH -
            (Number.parseInt(elStyle.paddingTop, 10) || 0) -
            (Number.parseInt(elStyle.paddingBottom, 10) || 0);
          const availW =
            parentW -
            (Number.parseInt(elStyle.paddingLeft, 10) || 0) -
            (Number.parseInt(elStyle.paddingRight, 10) || 0);
          if (availW > 0 && availH > 0) {
            const cols = Math.max(2, Math.floor(availW / cell.width));
            const rows = Math.max(1, Math.floor(availH / cell.height));
            if (currentTerminal.rows !== rows || currentTerminal.cols !== cols) {
              core?._renderService?.clear?.();
              currentTerminal.resize?.(cols, rows);
            }
            didCustomMobileFit = true;
          }
        }
      }

      if (!didCustomMobileFit) {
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
        lastSentResizeRef.current = { socket: activeSocket, cols, rows };
        sendSocketMessage(activeSocket, {
          type: 'resize',
          cols,
          rows,
        });
      }
    } catch {
      // Ignore layout fit errors while container is unmounting.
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
    if (terminalRef.current) {
      terminalRef.current.dispose();
      terminalRef.current = null;
    }
    fitAddonRef.current = null;
    lastSentResizeRef.current = { socket: null, cols: 0, rows: 0 };
    wasAtBottomRef.current = true;
    setShowScrollToBottom(false);
    setHasUnreadScrollOutput(false);
    setIsInitialized(false);
  }, [fitAddonRef, terminalRef]);

  const scrollToBottom = useCallback(() => {
    const term = terminalRef.current;
    if (!term) {
      return;
    }
    programmaticScrollRef.current = true;
    term.scrollToBottom?.();
    const viewport = term.element?.querySelector<HTMLElement>('.xterm-viewport');
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight;
    }
    programmaticScrollRef.current = false;
    wasAtBottomRef.current = true;
    setShowScrollToBottom(false);
    setHasUnreadScrollOutput(false);
  }, [terminalRef]);

  const focusTerminalFromUserGesture = useCallback(() => {
    const term = terminalRef.current;
    if (!term) {
      return;
    }
    if (isTouchCapableEnvironment()) {
      lastTouchFocusAtRef.current = Date.now();
    }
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
    if (!wasAtBottomRef.current) {
      setHasUnreadScrollOutput(true);
    }
  }, []);

  useEffect(() => {
    const terminalContainer = terminalContainerRef.current;
    if (!terminalContainer || !hasSelectedProject || isRestarting || terminalRef.current) {
      return undefined;
    }

    terminalContainer.classList.add('shell-terminal-surface');

    const nextTerminal = new Terminal({
      ...TERMINAL_OPTIONS,
      fontSize: fontSizeRef.current,
      ...(isDarkModeRef.current ? DARK_TERMINAL_COLORS : LIGHT_TERMINAL_COLORS),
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
      nextTerminal.loadAddon(new WebLinksAddon());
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
    wasAtBottomRef.current = true;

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

    let scrollThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    let autoScrollRaf: number | null = null;
    const viewportEl = terminalContainer.querySelector<HTMLElement>('.xterm-viewport');

    const evaluateScrollPosition = () => {
      if (programmaticScrollRef.current || scrollThrottleTimer !== null) {
        return;
      }
      scrollThrottleTimer = setTimeout(() => {
        scrollThrottleTimer = null;
        const activeBuf = nextTerminal.buffer?.active;
        let atBottom = true;
        if (
          activeBuf &&
          typeof activeBuf.viewportY === 'number' &&
          typeof activeBuf.baseY === 'number'
        ) {
          atBottom = activeBuf.viewportY >= activeBuf.baseY;
        }
        if (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight + 4) {
          const remainingPx =
            viewportEl.scrollHeight - viewportEl.scrollTop - viewportEl.clientHeight;
          if (remainingPx > 8) {
            atBottom = false;
          }
        }
        wasAtBottomRef.current = atBottom;
        setShowScrollToBottom(!atBottom);
        if (atBottom) {
          setHasUnreadScrollOutput(false);
        }
      }, SCROLL_CHECK_THROTTLE_MS);
    };

    const scrollSub = nextTerminal.onScroll?.(evaluateScrollPosition);
    const writeParsedSub = nextTerminal.onWriteParsed?.(() => {
      if (!wasAtBottomRef.current) {
        setHasUnreadScrollOutput(true);
        return;
      }
      if (autoScrollRaf !== null) {
        return;
      }
      autoScrollRaf = window.requestAnimationFrame(() => {
        autoScrollRaf = null;
        const activeBuf = nextTerminal.buffer?.active;
        if (activeBuf && activeBuf.viewportY < activeBuf.baseY) {
          programmaticScrollRef.current = true;
          nextTerminal.scrollToBottom?.();
          programmaticScrollRef.current = false;
        }
      });
    });

    nextTerminal.element?.addEventListener('wheel', evaluateScrollPosition, { passive: true });
    viewportEl?.addEventListener('scroll', evaluateScrollPosition, { passive: true });

    let pinchActive = false;
    let pinchStartDist = 0;
    let pinchStartFont = DEFAULT_TERMINAL_FONT_SIZE;
    let pinchThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingPinchFontSize: number | null = null;

    const applyPinchFontSize = (nextSize: number) => {
      if (nextSize === fontSizeRef.current) {
        return;
      }
      fontSizeRef.current = nextSize;
      setFontSize(nextSize);
      writeUserPreference('terminalFontSize', nextSize);
      nextTerminal.options.fontSize = nextSize;
      fitTerminal();
    };

    let touchTracking = false;
    let scrollClaimed = false;
    let longPressTriggered = false;
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastMoveTime = 0;
    let scrollVelocity = 0;
    let coastRaf = 0;
    let startTarget: Element | null = null;

    const cancelLongPress = () => {
      if (longPressTimer !== null) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const cancelCoast = () => {
      if (coastRaf) {
        window.cancelAnimationFrame(coastRaf);
        coastRaf = 0;
      }
    };

    const getTouchPairDistance = (touches: TouchList): number => {
      const first = touches[0]!;
      const second = touches[1]!;
      return Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
    };

    const onTouchStart = (event: TouchEvent) => {
      cancelCoast();

      if (event.touches.length === 2) {
        cancelLongPress();
        touchTracking = false;
        scrollClaimed = false;
        pinchActive = true;
        pinchStartDist = getTouchPairDistance(event.touches);
        pinchStartFont = fontSizeRef.current;
        return;
      }

      if (event.touches.length !== 1) {
        cancelLongPress();
        touchTracking = false;
        return;
      }

      const touch = event.touches[0]!;
      pinchActive = false;
      touchTracking = true;
      scrollClaimed = false;
      longPressTriggered = false;
      startX = touch.clientX;
      startY = touch.clientY;
      lastY = touch.clientY;
      lastMoveTime = performance.now();
      scrollVelocity = 0;
      startTarget = event.target as Element | null;

      cancelLongPress();
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (!touchTracking || scrollClaimed || pinchActive) {
          return;
        }
        longPressTriggered = true;
        helperTextarea?.blur();
        interactionHandlersRef?.current?.onLongPressCopy?.();
      }, LONG_PRESS_DELAY_MS);

      event.stopPropagation();
    };

    const onTouchMove = (event: TouchEvent) => {
      if (pinchActive && event.touches.length === 2 && pinchStartDist > 0) {
        event.preventDefault();
        event.stopPropagation();
        const dist = getTouchPairDistance(event.touches);
        const nextSize = clampFontSize(pinchStartFont * (dist / pinchStartDist));
        if (pinchThrottleTimer === null) {
          applyPinchFontSize(nextSize);
          pinchThrottleTimer = setTimeout(() => {
            pinchThrottleTimer = null;
            if (pendingPinchFontSize !== null) {
              const trailingSize = pendingPinchFontSize;
              pendingPinchFontSize = null;
              applyPinchFontSize(trailingSize);
            }
          }, PINCH_ZOOM_THROTTLE_MS);
        } else {
          pendingPinchFontSize = nextSize;
        }
        return;
      }

      if (!touchTracking || event.touches.length !== 1 || longPressTriggered) {
        cancelLongPress();
        return;
      }

      const touch = event.touches[0]!;
      const totalMove = Math.hypot(touch.clientX - startX, touch.clientY - startY);
      if (totalMove > LONG_PRESS_MOVE_LIMIT_PX) {
        cancelLongPress();
      }

      const y = touch.clientY;
      if (!scrollClaimed) {
        if (Math.abs(y - startY) < SCROLL_CLAIM_PX) {
          return;
        }
        scrollClaimed = true;
        cancelLongPress();
      }

      event.stopPropagation();
      event.preventDefault();

      const now = performance.now();
      const dt = now - lastMoveTime;
      const dy = lastY - y;

      if (Math.abs(dy) >= 1) {
        const isAlt = nextTerminal.buffer?.active?.type === 'alternate';
        if (isAlt && viewportEl) {
          viewportEl.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: dy,
              deltaMode: WheelEvent.DOM_DELTA_PIXEL,
              bubbles: true,
              cancelable: true,
            }),
          );
        } else if (viewportEl) {
          if (dt > 0) {
            scrollVelocity = dy / dt;
          }
          viewportEl.scrollTop += dy;
          evaluateScrollPosition();
        }
        lastY = y;
        lastMoveTime = now;
      }
    };

    const runMomentumCoast = () => {
      scrollVelocity *= 0.96;
      if (Math.abs(scrollVelocity) < 0.05 || !viewportEl) {
        coastRaf = 0;
        evaluateScrollPosition();
        return;
      }
      const prevTop = viewportEl.scrollTop;
      viewportEl.scrollTop += scrollVelocity * 16;
      evaluateScrollPosition();
      if (viewportEl.scrollTop === prevTop) {
        coastRaf = 0;
        return;
      }
      coastRaf = window.requestAnimationFrame(runMomentumCoast);
    };

    const onTouchEnd = (event: TouchEvent) => {
      cancelLongPress();

      if (pinchActive) {
        if (event.touches.length === 0) {
          pinchActive = false;
          if (pinchThrottleTimer !== null) {
            clearTimeout(pinchThrottleTimer);
            pinchThrottleTimer = null;
          }
          if (pendingPinchFontSize !== null) {
            const finalPinchSize = pendingPinchFontSize;
            pendingPinchFontSize = null;
            applyPinchFontSize(finalPinchSize);
          }
        }
        event.preventDefault();
        return;
      }

      if (!touchTracking) {
        return;
      }
      touchTracking = false;

      if (longPressTriggered) {
        longPressTriggered = false;
        event.preventDefault();
        return;
      }

      const isAlt = nextTerminal.buffer?.active?.type === 'alternate';
      if (scrollClaimed) {
        event.preventDefault();
        if (!isAlt && Math.abs(scrollVelocity) > 0.15) {
          coastRaf = window.requestAnimationFrame(runMomentumCoast);
        }
        return;
      }

      const changed = event.changedTouches[0];
      if (!changed) {
        return;
      }
      const dx = Math.abs(changed.clientX - startX);
      const dy = Math.abs(changed.clientY - startY);
      if (
        dx < TAP_THRESHOLD_PX &&
        dy < TAP_THRESHOLD_PX &&
        startTarget &&
        terminalContainer.contains(startTarget)
      ) {
        lastTouchFocusAtRef.current = Date.now();
        nextTerminal.focus?.();
        helperTextarea?.focus({ preventScroll: true });

        const xtermEl = nextTerminal.element;
        if (xtermEl) {
          const tapX = startX;
          const tapY = startY;
          window.setTimeout(() => {
            if (inTouchFocusWindow()) {
              return;
            }
            if (helperTextarea && document.activeElement !== helperTextarea) {
              return;
            }
            const mouseInit: MouseEventInit = {
              clientX: tapX,
              clientY: tapY,
              button: 0,
              buttons: 1,
              bubbles: true,
              cancelable: true,
            };
            xtermEl.dispatchEvent(new MouseEvent('mousedown', mouseInit));
            xtermEl.dispatchEvent(new MouseEvent('mouseup', { ...mouseInit, buttons: 0 }));
          }, TOUCH_FOCUS_GUARD_MS + 150);
        }

        event.preventDefault();
      }
    };

    const onTouchCancel = () => {
      cancelLongPress();
      if (pinchThrottleTimer !== null) {
        clearTimeout(pinchThrottleTimer);
        pinchThrottleTimer = null;
      }
      pendingPinchFontSize = null;
      pinchActive = false;
      touchTracking = false;
      scrollClaimed = false;
      longPressTriggered = false;
    };

    terminalContainer.addEventListener('touchstart', onTouchStart, {
      capture: true,
      passive: false,
    });
    terminalContainer.addEventListener('touchmove', onTouchMove, {
      capture: true,
      passive: false,
    });
    terminalContainer.addEventListener('touchend', onTouchEnd, {
      capture: true,
      passive: false,
    });
    terminalContainer.addEventListener('touchcancel', onTouchCancel, {
      capture: true,
    });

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
      cancelLongPress();
      cancelCoast();
      if (pinchThrottleTimer !== null) clearTimeout(pinchThrottleTimer);
      if (scrollThrottleTimer !== null) clearTimeout(scrollThrottleTimer);
      if (autoScrollRaf !== null) window.cancelAnimationFrame(autoScrollRaf);
      if (roTimer !== null) clearTimeout(roTimer);
      if (winResizeTimer !== null) clearTimeout(winResizeTimer);
      if (orientationTimer !== null) clearTimeout(orientationTimer);

      helperTextarea?.removeEventListener('compositionstart', handleCompositionStart);
      helperTextarea?.removeEventListener('compositionend', handleCompositionEnd);
      helperTextarea?.removeEventListener('blur', handleTextareaBlur);
      terminalContainer.removeEventListener('copy', handleTerminalCopy);
      terminalContainer.removeEventListener('paste', handleTerminalPaste, true);
      terminalContainer.removeEventListener('touchstart', onTouchStart, { capture: true });
      terminalContainer.removeEventListener('touchmove', onTouchMove, { capture: true });
      terminalContainer.removeEventListener('touchend', onTouchEnd, { capture: true });
      terminalContainer.removeEventListener('touchcancel', onTouchCancel, { capture: true });
      nextTerminal.element?.removeEventListener('wheel', evaluateScrollPosition);
      viewportEl?.removeEventListener('scroll', evaluateScrollPosition);
      window.removeEventListener('resize', onWindowResize);
      orientation?.removeEventListener?.('change', onOrientationChange);

      bufferChangeSub?.dispose?.();
      scrollSub?.dispose?.();
      writeParsedSub?.dispose?.();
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
      if (keyboardOpen && wasAtBottomRef.current) {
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
