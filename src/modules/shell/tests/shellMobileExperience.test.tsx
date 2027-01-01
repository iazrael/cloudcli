import React from 'react';
import type { ClipboardSelectionType } from '@xterm/addon-clipboard';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ShellCopyOverlay from '@/modules/shell/modals/ShellCopyOverlay';
import {
  applyModifiersToTerminalData,
  buildPastePreviewSummary,
  createSafeOscClipboardProvider,
  encodeTerminalKeyCombo,
  formatOscClipboardPreview,
  prepareTerminalPastePayload,
  requiresPasteConfirmation,
} from '@/modules/shell/utils/shellKeyEncoding';
import { StandaloneShell } from '@/modules/standalone-shell';
import {
  EMPTY_SHELL_MODIFIERS,
  MAX_OSC_CLIPBOARD_LENGTH,
  TERMINAL_INIT_DELAY_MS,
} from '@/shared/constants';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import type { Project } from '@/shared/types';
import { readUserPreference, resetUserPreferences } from '@/shared/userSettings';

type MockTerminalInstance = {
  options: Record<string, unknown>;
  cols: number;
  rows: number;
  element: HTMLDivElement | null;
  viewport: HTMLDivElement | null;
  textarea: HTMLTextAreaElement | null;
  modes: {
    applicationCursorKeysMode: boolean;
    bracketedPasteMode: boolean;
  };
  buffer: {
    active: {
      type: 'normal' | 'alternate';
      baseY: number;
      cursorY: number;
      viewportY: number;
      length: number;
      getLine: (index: number) => { translateToString: () => string } | undefined;
    };
  };
  selectionText: string;
  focusCalls: number;
  scrollToBottomCalls: number;
  emitData: (data: string) => void;
  emitScroll: () => void;
  emitWriteParsed: () => void;
  oscProvider: {
    readText: (selection: string) => Promise<string>;
    writeText: (selection: string, text: string) => Promise<void>;
  } | null;
};

const { mockTerminals, clipboardWrites, clipboardCopyState } = vi.hoisted(() => ({
  mockTerminals: [] as MockTerminalInstance[],
  clipboardWrites: [] as string[],
  clipboardCopyState: { ok: true },
}));

vi.mock('@/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    copyTextToClipboard: vi.fn(async (text: string) => {
      if (!clipboardCopyState.ok) {
        return false;
      }
      clipboardWrites.push(text);
      return true;
    }),
  };
});

vi.mock('@xterm/addon-clipboard', () => ({
  ClipboardAddon: class {
    provider: unknown;
    constructor(_base64?: unknown, provider?: unknown) {
      this.provider = provider;
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));

vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    element: HTMLDivElement | null = null;
    viewport: HTMLDivElement | null = null;
    textarea: HTMLTextAreaElement | null = null;
    selectionText = '';
    focusCalls = 0;
    scrollToBottomCalls = 0;
    modes = {
      applicationCursorKeysMode: false,
      bracketedPasteMode: true,
    };
    lines: string[] = ['azrael@mac cloudcli % ls', 'README.md  package.json  src'];
    buffer = {
      active: {
        type: 'normal' as 'normal' | 'alternate',
        baseY: 0,
        cursorY: 1,
        viewportY: 0,
        get length() {
          return 2;
        },
        getLine: (idx: number) => ({
          translateToString: () => this.lines[idx] ?? '',
        }),
      },
      onBufferChange: () => ({ dispose() {} }),
    };
    oscProvider: MockTerminalInstance['oscProvider'] = null;
    private dataListeners: Array<(data: string) => void> = [];
    private scrollListeners: Array<() => void> = [];
    private writeParsedListeners: Array<() => void> = [];

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      mockTerminals.push(this as unknown as MockTerminalInstance);
    }

    loadAddon(addon: { provider?: MockTerminalInstance['oscProvider'] }) {
      if (addon && addon.provider) {
        this.oscProvider = addon.provider;
      }
    }

    open(container: HTMLElement) {
      const root = document.createElement('div');
      root.className = 'xterm';
      const viewport = document.createElement('div');
      viewport.className = 'xterm-viewport';
      Object.defineProperty(viewport, 'scrollHeight', { value: 600, configurable: true });
      Object.defineProperty(viewport, 'clientHeight', { value: 200, configurable: true });
      viewport.scrollTop = 400;

      const screenEl = document.createElement('div');
      screenEl.className = 'xterm-screen';
      const rowSpan = document.createElement('span');
      rowSpan.textContent = 'azrael@mac %';
      screenEl.appendChild(rowSpan);

      const textarea = document.createElement('textarea');
      textarea.className = 'xterm-helper-textarea';

      root.appendChild(viewport);
      root.appendChild(screenEl);
      root.appendChild(textarea);
      container.appendChild(root);

      this.element = root;
      this.viewport = viewport;
      this.textarea = textarea;
    }

    focus() {
      this.focusCalls += 1;
      this.textarea?.focus();
    }

    attachCustomKeyEventHandler() {}

    onData(cb: (data: string) => void) {
      this.dataListeners.push(cb);
      return {
        dispose: () => {
          this.dataListeners = this.dataListeners.filter((fn) => fn !== cb);
        },
      };
    }

    onScroll(cb: () => void) {
      this.scrollListeners.push(cb);
      return {
        dispose: () => {
          this.scrollListeners = this.scrollListeners.filter((fn) => fn !== cb);
        },
      };
    }

    onWriteParsed(cb: () => void) {
      this.writeParsedListeners.push(cb);
      return {
        dispose: () => {
          this.writeParsedListeners = this.writeParsedListeners.filter((fn) => fn !== cb);
        },
      };
    }

    emitData(data: string) {
      for (const listener of this.dataListeners) {
        listener(data);
      }
    }

    emitScroll() {
      for (const listener of this.scrollListeners) {
        listener();
      }
    }

    emitWriteParsed() {
      for (const listener of this.writeParsedListeners) {
        listener();
      }
    }

    getSelection() {
      return this.selectionText;
    }

    hasSelection() {
      return this.selectionText.length > 0;
    }

    clearSelection() {
      this.selectionText = '';
    }

    scrollToBottom() {
      this.scrollToBottomCalls += 1;
      this.buffer.active.viewportY = this.buffer.active.baseY;
      if (this.viewport) {
        this.viewport.scrollTop = 400;
      }
    }

    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }

    clear() {}
    write(chunk: string) {
      this.lines.push(chunk);
      this.emitWriteParsed();
    }
    refresh() {}
    dispose() {}
  },
}));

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

  constructor() {
    FakeSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const projectA: Project = {
  id: 'proj-a',
  projectId: 'proj-a',
  name: 'project-a',
  displayName: 'Project A',
  path: '/tmp/project-a',
  fullPath: '/tmp/project-a',
};

const projectB: Project = {
  id: 'proj-b',
  projectId: 'proj-b',
  name: 'project-b',
  displayName: 'Project B',
  path: '/tmp/project-b',
  fullPath: '/tmp/project-b',
};

function readSentInputs(socket: FakeSocket): string[] {
  return socket.sent
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((msg) => msg.type === 'input')
    .map((msg) => msg.data ?? '');
}

describe('Stage B mobile terminal UX, touch gestures, and clipboard security', () => {
  const originalInnerWidth = window.innerWidth;
  const originalMaxTouchPoints = navigator.maxTouchPoints;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('WebSocket', FakeSocket);
    Object.defineProperty(window, 'innerWidth', {
      value: 390,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', {
      value: 5,
      configurable: true,
    });
    localStorage.clear();
    resetUserPreferences();
    FakeSocket.instances = [];
    mockTerminals.length = 0;
    clipboardWrites.length = 0;
    clipboardCopyState.ok = true;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'innerWidth', {
      value: originalInnerWidth,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', {
      value: originalMaxTouchPoints,
      configurable: true,
    });
  });

  it('encodes sticky Ctrl/Alt combos, DECCKM cursor mode, and skips CJK IME composition without double-encoding', () => {
    expect(encodeTerminalKeyCombo('c', { ctrl: true, alt: false, shift: false })).toBe('\x03');
    expect(encodeTerminalKeyCombo('d', { ctrl: true, alt: false, shift: false })).toBe('\x04');
    expect(encodeTerminalKeyCombo('z', { ctrl: true, alt: false, shift: false })).toBe('\x1a');
    expect(encodeTerminalKeyCombo('l', { ctrl: true, alt: false, shift: false })).toBe('\x0c');
    expect(encodeTerminalKeyCombo('\x03', { ctrl: true, alt: false, shift: false })).toBe('\x03');
    expect(encodeTerminalKeyCombo('b', { ctrl: false, alt: true, shift: false })).toBe('\x1bb');
    expect(encodeTerminalKeyCombo('ShiftTab', EMPTY_SHELL_MODIFIERS)).toBe('\x1b[Z');

    // DECCKM normal vs application cursor keys mode
    expect(
      encodeTerminalKeyCombo('Up', EMPTY_SHELL_MODIFIERS, { applicationCursorKeysMode: false }),
    ).toBe('\x1b[A');
    expect(
      encodeTerminalKeyCombo('Up', EMPTY_SHELL_MODIFIERS, { applicationCursorKeysMode: true }),
    ).toBe('\x1bOA');
    expect(
      encodeTerminalKeyCombo('Left', { ctrl: true, alt: false, shift: false }),
    ).toBe('\x1b[1;5D');

    // CJK IME composition must not be intercepted or consume sticky Ctrl
    const duringIme = applyModifiersToTerminalData(
      'zhong',
      { ctrl: true, alt: false, shift: false },
      { isComposing: true },
    );
    expect(duringIme).toEqual({ output: 'zhong', consumedModifiers: false });

    const committedChinese = applyModifiersToTerminalData('中文', {
      ctrl: true,
      alt: false,
      shift: false,
    });
    expect(committedChinese).toEqual({ output: '中文', consumedModifiers: false });

    const afterIme = applyModifiersToTerminalData(
      'c',
      { ctrl: true, alt: false, shift: false },
      { isComposing: false },
    );
    expect(afterIme).toEqual({ output: '\x03', consumedModifiers: true });
  });

  it('keeps soft keyboard closed on mobile open/shortcut taps, toggles keyboard on KB button, and coordinates sticky modifiers with IME', () => {
    render(
      <ThemeProvider>
        <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    const socket = FakeSocket.instances[0]!;
    const term = mockTerminals[0]!;
    act(() => {
      socket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS + 50);
    });

    // Opening terminal on mobile must NOT auto-focus textarea
    expect(term.focusCalls).toBe(0);
    expect(document.activeElement).not.toBe(term.textarea);

    // Tapping TouchBar Up arrow in DECCKM mode sends SS3 sequence without popping keyboard
    term.modes.applicationCursorKeysMode = true;
    fireEvent.click(screen.getByTestId('shell-key-up'));
    expect(readSentInputs(socket)).toEqual(['\x1bOA']);
    expect(document.activeElement).not.toBe(term.textarea);

    // Arming Ctrl, running Chinese IME composition, then typing 'c'
    const ctrlBtn = screen.getByTestId('shell-key-ctrl');
    fireEvent.click(ctrlBtn);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      term.textarea!.dispatchEvent(new Event('compositionstart'));
      term.emitData('你好');
      term.textarea!.dispatchEvent(new Event('compositionend'));
    });
    // Chinese characters pass through untouched and Ctrl remains armed
    expect(readSentInputs(socket)).toEqual(['\x1bOA', '你好']);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      term.emitData('c');
    });
    expect(readSentInputs(socket)).toEqual(['\x1bOA', '你好', '\x03']);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('false');

    // KB button explicitly focuses and second tap blurs the hidden helper textarea
    const kbBtn = screen.getByTestId('shell-key-keyboard');
    fireEvent.click(kbBtn);
    expect(document.activeElement).toBe(term.textarea);
    fireEvent.click(kbBtn);
    expect(document.activeElement).not.toBe(term.textarea);
  });

  it('supports pinch-to-zoom persistence, off-bottom unread indicator, alt-screen wheel synthesis, and long-press CopyOverlay', () => {
    render(
      <ThemeProvider>
        <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    const socket = FakeSocket.instances[0]!;
    const term = mockTerminals[0]!;
    act(() => {
      socket.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS + 50);
    });

    const surface = term.element!.parentElement!;

    // 1. Two-finger pinch-to-zoom updates fontSize and persists to userSettings
    fireEvent.touchStart(surface, {
      touches: [
        { clientX: 100, clientY: 100 },
        { clientX: 200, clientY: 100 },
      ],
    });
    fireEvent.touchMove(surface, {
      touches: [
        { clientX: 50, clientY: 100 },
        { clientX: 250, clientY: 100 },
      ],
    });
    fireEvent.touchEnd(surface, { touches: [], changedTouches: [{ clientX: 250, clientY: 100 }] });

    expect(term.options.fontSize).toBe(28);
    expect(readUserPreference('terminalFontSize', 14)).toBe(28);

    // 1b. Sub-threshold (< 4px) touch micro-moves are completely intercepted in capture phase
    // and never leak orphaned touchmove events to xterm's internal DOM listeners.
    let leakedTouchEvents = 0;
    const onInnerTouch = () => {
      leakedTouchEvents += 1;
    };
    term.element!.addEventListener('touchstart', onInnerTouch);
    term.element!.addEventListener('touchmove', onInnerTouch);
    term.element!.addEventListener('touchend', onInnerTouch);
    term.element!.addEventListener('touchcancel', onInnerTouch);

    fireEvent.touchStart(term.element!, {
      touches: [{ clientX: 120, clientY: 200 }],
    });
    // Move only 2px (< 4px SCROLL_CLAIM_PX deadzone)
    fireEvent.touchMove(term.element!, {
      touches: [{ clientX: 120, clientY: 198 }],
    });
    fireEvent.touchCancel(term.element!, {
      touches: [],
    });
    expect(leakedTouchEvents).toBe(0);
    term.element!.removeEventListener('touchstart', onInnerTouch);
    term.element!.removeEventListener('touchmove', onInnerTouch);
    term.element!.removeEventListener('touchend', onInnerTouch);
    term.element!.removeEventListener('touchcancel', onInnerTouch);

    // 2. Scroll away from bottom locks off-bottom SYNCHRONOUSLY (0ms, no 80ms throttle window!):
    // immediate continuous PTY output + animation frame must NOT yank scroll back to bottom.
    term.buffer.active.baseY = 50;
    term.buffer.active.viewportY = 10;
    term.viewport!.scrollTop = 100;
    act(() => {
      term.emitScroll();
      // Deliberately 0ms wait here: output arrives immediately inside the 80ms UI throttle window!
      socket.onmessage?.({
        data: JSON.stringify({ type: 'output', data: 'background build line\r\n' }),
      });
      vi.advanceTimersByTime(20);
    });

    const scrollBtn = screen.getByTestId('shell-scroll-to-bottom');
    expect(scrollBtn).toBeTruthy();
    expect(screen.getByTestId('shell-scroll-unread-dot')).toBeTruthy();
    expect(term.scrollToBottomCalls).toBe(0);

    fireEvent.click(scrollBtn);
    expect(term.scrollToBottomCalls).toBe(1);
    expect(screen.queryByTestId('shell-scroll-to-bottom')).toBeNull();
    expect(document.activeElement).not.toBe(term.textarea);

    // 2b. Rapid off-bottom -> onWriteParsed output -> back-to-bottom inside a single 80ms UI throttle window
    // must NOT leave a stale unread scroll-to-bottom indicator once the throttle flushes!
    term.buffer.active.baseY = 50;
    term.buffer.active.viewportY = 40;
    term.viewport!.scrollTop = 300;
    act(() => {
      // Prime the 80ms scroll UI throttle window starting from off-bottom -> back to bottom
      term.emitScroll();
    });
    term.buffer.active.viewportY = 50;
    term.viewport!.scrollTop = 400;
    act(() => {
      // Return to bottom so `lastEmittedAtBottom` becomes true while starting a fresh 80ms throttle window
      vi.advanceTimersByTime(100);
      term.emitScroll();
    });
    act(() => {
      // Inside the active 80ms throttle window: scroll up -> local writeParsed marks unread -> scroll right back to bottom
      term.buffer.active.viewportY = 20;
      term.viewport!.scrollTop = 200;
      term.emitScroll();
      term.emitWriteParsed();
    });
    expect(screen.getByTestId('shell-scroll-to-bottom')).toBeTruthy();
    expect(screen.getByTestId('shell-scroll-unread-dot')).toBeTruthy();

    act(() => {
      // User immediately scrolls back to bottom before the 80ms throttle expires
      term.buffer.active.viewportY = 50;
      term.viewport!.scrollTop = 400;
      term.emitScroll();
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByTestId('shell-scroll-to-bottom')).toBeNull();
    expect(screen.queryByTestId('shell-scroll-unread-dot')).toBeNull();

    // 3. Alternate screen (vim/less) converts single-finger touch scroll into synthetic WheelEvent
    term.buffer.active.type = 'alternate';
    const wheelEvents: number[] = [];
    term.viewport!.addEventListener('wheel', (e) => {
      wheelEvents.push((e as WheelEvent).deltaY);
    });

    fireEvent.touchStart(surface, {
      touches: [{ clientX: 120, clientY: 200 }],
    });
    fireEvent.touchMove(surface, {
      touches: [{ clientX: 120, clientY: 160 }],
    });
    fireEvent.touchEnd(surface, {
      touches: [],
      changedTouches: [{ clientX: 120, clientY: 160 }],
    });
    expect(wheelEvents.length).toBeGreaterThan(0);
    expect(wheelEvents[0]).toBe(40);

    // 4. Stationary 550ms long-press opens native selection CopyOverlay without implicit clipboard writes,
    // and ignores any stray DOM selection outside the overlay when clicking Copy All.
    term.buffer.active.type = 'normal';
    const strayExternalNode = document.createElement('p');
    strayExternalNode.textContent = 'OUTSIDE_CHAT_SELECTION';
    document.body.appendChild(strayExternalNode);
    const strayRange = document.createRange();
    strayRange.selectNodeContents(strayExternalNode);
    const domSelection = window.getSelection();
    domSelection?.removeAllRanges();
    domSelection?.addRange(strayRange);

    expect(clipboardWrites).toEqual([]);
    fireEvent.touchStart(surface, {
      touches: [{ clientX: 140, clientY: 140 }],
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.touchEnd(surface, {
      touches: [],
      changedTouches: [{ clientX: 140, clientY: 140 }],
    });

    expect(screen.getByTestId('shell-copy-overlay')).toBeTruthy();
    expect(clipboardWrites).toEqual([]);

    fireEvent.click(screen.getByTestId('shell-copy-confirm'));
    expect(clipboardWrites.length).toBe(1);
    expect(clipboardWrites[0]).toContain('README.md');
    expect(clipboardWrites[0]).not.toContain('OUTSIDE_CHAT_SELECTION');
    domSelection?.removeAllRanges();
    strayExternalNode.remove();

    // 5. Pinch-to-zoom trailing throttle flushes rapid sub-50ms pinch moves on touchEnd
    fireEvent.click(screen.getByTestId('shell-copy-close'));
    fireEvent.touchStart(surface, {
      touches: [
        { clientX: 100, clientY: 100 },
        { clientX: 300, clientY: 100 },
      ],
    });
    // First move triggers immediate update and starts 50ms throttle window (28 * 150 / 200 = 21)
    fireEvent.touchMove(surface, {
      touches: [
        { clientX: 125, clientY: 100 },
        { clientX: 275, clientY: 100 },
      ],
    });
    expect(term.options.fontSize).toBe(21);
    // Second move within the same 50ms throttle window queues trailing size (28 * 100 / 200 = 14)
    fireEvent.touchMove(surface, {
      touches: [
        { clientX: 150, clientY: 100 },
        { clientX: 250, clientY: 100 },
      ],
    });
    fireEvent.touchEnd(surface, {
      touches: [],
      changedTouches: [{ clientX: 250, clientY: 100 }],
    });
    expect(term.options.fontSize).toBe(14);
    expect(readUserPreference('terminalFontSize', 14)).toBe(14);
  });

  it('blocks delayed clipboard paste across project switches or tab deactivation, requires confirmation for multiline/tab/control text, and restricts OSC 52 writes strictly to command mode', async () => {
    // 1. Direct unit check on OSC 52 provider security: blocked in both interactive AND agent modes
    const approvedWrites: string[] = [];
    let currentMode: 'interactive' | 'agent' | 'command' = 'interactive';
    const osc = createSafeOscClipboardProvider({
      getMode: () => currentMode,
      onAuthorizedWriteCandidate: (txt) => approvedWrites.push(txt),
    });
    const sysSelection = 'c' as ClipboardSelectionType;
    expect(await osc.readText(sysSelection)).toBe('');
    await osc.writeText(sysSelection, 'sneaky-overwrite');
    expect(approvedWrites).toEqual([]);
    currentMode = 'agent';
    await osc.writeText(sysSelection, 'agent-sneaky-overwrite');
    expect(approvedWrites).toEqual([]);
    currentMode = 'command';
    await osc.writeText(sysSelection, 'DEVICE-CODE-1234');
    expect(approvedWrites).toEqual(['DEVICE-CODE-1234']);
    // Oversized OSC 52 payload (> 64 KiB) is dropped
    await osc.writeText(sysSelection, 'A'.repeat(MAX_OSC_CLIPBOARD_LENGTH + 1));
    expect(approvedWrites).toEqual(['DEVICE-CODE-1234']);
    expect(formatOscClipboardPreview('CODE\x1b[31m\nNEXT', 12)).toBe('CODE[ESC][31…');

    // Bracketed paste sanitizer + Tab (\t) paste confirmation check
    expect(requiresPasteConfirmation('git status')).toBe(false);
    expect(requiresPasteConfirmation('git\tcheckout')).toBe(true);
    expect(buildPastePreviewSummary('git\tcheckout').controlTokens).toContain('TAB');
    expect(buildPastePreviewSummary('git\tcheckout').previewText).toBe('git[TAB]checkout');
    expect(requiresPasteConfirmation('line1\nline2')).toBe(true);
    expect(requiresPasteConfirmation('bad\x03interrupt')).toBe(true);
    expect(buildPastePreviewSummary('hi\x1b[31m\nthere').controlTokens).toContain('ESC');
    expect(prepareTerminalPastePayload('a\x1b[201~rm -rf /\nb', true)).toBe(
      '\x1b[200~arm -rf /\rb\x1b[201~',
    );
    expect(prepareTerminalPastePayload('a\x1b[20\x1b[201~1~rm -rf /\nb', true)).toBe(
      '\x1b[200~arm -rf /\rb\x1b[201~',
    );
    expect(prepareTerminalPastePayload('a\x9b201~rm\x1b[20\x9b201~1~\x1b[0201;1~b', true)).toBe(
      '\x1b[200~armb\x1b[201~',
    );

    // 2. Async clipboard race: start paste in Project A, switch to Project B before clipboard resolves
    let resolveClip: ((val: string) => void) | null = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              resolveClip = resolve;
            }),
        ),
      },
    });

    const view = render(
      <ThemeProvider>
        <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    const socketA = FakeSocket.instances[0]!;
    act(() => {
      socketA.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS + 50);
    });

    // Trigger paste while on Project A
    fireEvent.click(screen.getByTestId('shell-key-paste'));

    // Switch to Project B BEFORE readText resolves
    view.rerender(
      <ThemeProvider>
        <StandaloneShell project={projectB} mode="interactive" showHeader={false} />
      </ThemeProvider>,
    );

    const socketB = FakeSocket.instances[1]!;
    act(() => {
      socketB.onopen?.();
      vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS + 50);
    });

    // Now resolve the delayed clipboard promise from Project A
    await act(async () => {
      resolveClip?.('echo wrong-target');
      await Promise.resolve();
    });

    // Neither Project A nor Project B may receive the stale paste!
    expect(readSentInputs(socketA)).toEqual([]);
    expect(readSentInputs(socketB)).toEqual([]);

    // 2b. Tab deactivation (isActive=false while keeping Shell mounted in hidden container)
    // invalidates in-flight single-line async clipboard reads AND closes pending paste modals without closing the socket!
    let resolveHiddenClip: ((val: string) => void) | null = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              resolveHiddenClip = resolve;
            }),
        ),
      },
    });

    fireEvent.click(screen.getByTestId('shell-key-paste'));
    // User switches to Chat tab before clipboard permission resolves -> isActive becomes false
    view.rerender(
      <ThemeProvider>
        <StandaloneShell
          project={projectB}
          mode="interactive"
          isActive={false}
          showHeader={false}
        />
      </ThemeProvider>,
    );

    await act(async () => {
      resolveHiddenClip?.('echo leaked-into-hidden-shell');
      await Promise.resolve();
    });
    expect(socketB.readyState).toBe(1);
    expect(readSentInputs(socketB)).toEqual([]);

    // Switch back to Shell tab -> active again, socketB still alive, still zero stale writes
    view.rerender(
      <ThemeProvider>
        <StandaloneShell
          project={projectB}
          mode="interactive"
          isActive={true}
          showHeader={false}
        />
      </ThemeProvider>,
    );
    expect(readSentInputs(socketB)).toEqual([]);

    // Open a multiline paste confirmation modal, then switch away (isActive=false) -> modal is dismissed immediately
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => 'echo modal-line-1\necho modal-line-2'),
      },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('shell-key-paste'));
      await Promise.resolve();
    });
    expect(screen.getByTestId('shell-paste-modal')).toBeTruthy();

    view.rerender(
      <ThemeProvider>
        <StandaloneShell
          project={projectB}
          mode="interactive"
          isActive={false}
          showHeader={false}
        />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('shell-paste-modal')).toBeNull();
    expect(socketB.readyState).toBe(1);

    // While hidden (`isActive=false`), stray plain-text `onData` (e.g. late IME commit) is blocked,
    // whereas automatic xterm terminal protocol replies (e.g. CPR `\x1b[24;1R` or OSC 11 reply) pass through!
    const hiddenTermB = mockTerminals[mockTerminals.length - 1]!;
    act(() => {
      hiddenTermB.emitData('late-ime-text');
      hiddenTermB.emitData('\x1b[24;1R');
    });
    expect(readSentInputs(socketB)).toEqual(['\x1b[24;1R']);
    socketB.sent.length = 0;

    view.rerender(
      <ThemeProvider>
        <StandaloneShell
          project={projectB}
          mode="interactive"
          isActive={true}
          showHeader={false}
        />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('shell-paste-modal')).toBeNull();
    expect(readSentInputs(socketB)).toEqual([]);

    // 3. Multiline paste on Project B opens confirmation preview and sends bracketed paste only on confirm
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => 'echo step1\necho step2\x03'),
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('shell-key-paste'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('shell-paste-modal')).toBeTruthy();
    expect(screen.getByTestId('shell-paste-control-warning').textContent).toContain('^C');
    expect(readSentInputs(socketB)).toEqual([]);

    fireEvent.click(screen.getByTestId('shell-paste-confirm'));
    expect(screen.queryByTestId('shell-paste-modal')).toBeNull();
    expect(readSentInputs(socketB)).toEqual(['\x1b[200~echo step1\recho step2\x03\x1b[201~']);

    // 4. Clipboard permission denied degrades gracefully to manual paste box,
    // surfacing escaped control-char preview and unbracketed multiline warning when bracketedPasteMode is off.
    const termB = mockTerminals[mockTerminals.length - 1]!;
    termB.modes.bracketedPasteMode = false;

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => {
          throw new Error('NotAllowedError');
        }),
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('shell-key-paste'));
      await Promise.resolve();
    });

    const manualTextarea = screen.getByTestId('shell-paste-manual-input');
    fireEvent.change(manualTextarea, { target: { value: 'echo a\x1b\necho b' } });
    expect(screen.getByTestId('shell-paste-preview').textContent).toContain('[ESC]');
    expect(screen.getByTestId('shell-paste-unbracketed-warning')).toBeTruthy();

    fireEvent.change(manualTextarea, { target: { value: 'pwd' } });
    termB.modes.bracketedPasteMode = true;
    fireEvent.click(screen.getByTestId('shell-paste-manual-submit'));
    expect(readSentInputs(socketB)).toEqual([
      '\x1b[200~echo step1\recho step2\x03\x1b[201~',
      '\x1b[200~pwd\x1b[201~',
    ]);

    // 5. Command/login mode renders escaped OSC 52 preview before user approves clipboard copy
    view.rerender(
      <ThemeProvider>
        <StandaloneShell
          project={projectB}
          command="codex login --device-auth"
          minimal={true}
        />
      </ThemeProvider>,
    );
    const termCommand = mockTerminals[mockTerminals.length - 1]!;
    await act(async () => {
      await termCommand.oscProvider?.writeText(sysSelection, 'AUTH-9988\x07');
    });
    expect(screen.getByTestId('shell-osc-clipboard-preview').textContent).toContain(
      'AUTH-9988[^G]',
    );
    expect(clipboardWrites).toEqual([]);
    fireEvent.click(screen.getByTestId('shell-osc-clipboard-approve'));
    expect(clipboardWrites).toEqual(['AUTH-9988\x07']);
  });

  it('renders low-profile monochrome TouchBar without descender clipping, and collapses ShellHeader + switches TouchBar to single-row core keys when the soft keyboard opens', async () => {
    try {
      render(
        <ThemeProvider>
          <StandaloneShell project={projectA} mode="interactive" showHeader={false} />
        </ThemeProvider>,
      );

      const socket = FakeSocket.instances[0]!;
      const term = mockTerminals[0]!;
      act(() => {
        socket.onopen?.();
        vi.advanceTimersByTime(TERMINAL_INIT_DELAY_MS + 50);
      });

      // 1. Theme-adaptive compact ShellHeader (no hardcoded dark gray bg-gray-800 or solid red bg-red-600)
      const shellHeader = screen.getByTestId('shell-header');
      expect(shellHeader.className).not.toContain('bg-gray-800');
      expect(shellHeader.getAttribute('data-mobile-collapsed')).toBeNull();
      const disconnectBtn = screen.getByRole('button', { name: /disconnect/i });
      expect(disconnectBtn.className).not.toContain('bg-red-600');

      // 2. Compact monochrome TouchBar: no loud blue/red fill blocks on Enter, ^C, or More,
      // and PgUp / PgDn labels use normal line-height without leading-none / truncate clipping.
      const touchbar = screen.getByTestId('shell-touchbar');
      expect(touchbar.getAttribute('data-compact-mode')).toBe('standard');
      expect(screen.getByTestId('shell-touchbar-row-0')).toBeTruthy();
      expect(screen.getByTestId('shell-touchbar-row-1')).toBeTruthy();

      const enterBtn = screen.getByTestId('shell-key-enter');
      const ctrlCBtn = screen.getByTestId('shell-key-ctrl-c');
      expect(enterBtn.className).not.toContain('bg-blue-600');
      expect(ctrlCBtn.className).not.toContain('bg-red-500');

      fireEvent.click(screen.getByTestId('shell-key-more'));
      const pgUpBtn = screen.getByTestId('shell-key-pgup');
      const pgDnBtn = screen.getByTestId('shell-key-pgdn');
      expect(pgUpBtn.className).toContain('leading-normal');
      expect(pgUpBtn.className).not.toContain('leading-none');
      const pgUpSpan = pgUpBtn.querySelector('span')!;
      expect(pgUpSpan.className).not.toContain('truncate');
      expect(pgUpSpan.textContent).toBe('PgUp');
      expect(pgDnBtn.querySelector('span')?.textContent).toBe('PgDn');

      // 3. Open mobile soft keyboard (`textarea` focused + root `data-keyboard-open="true"`):
      // ShellHeader collapses on mobile (`hidden md:block`) and TouchBar shrinks to 1 single core row (no redundant Enter).
      await act(async () => {
        fireEvent.click(screen.getByTestId('shell-key-keyboard'));
        document.documentElement.dataset.keyboardOpen = 'true';
        await Promise.resolve();
        vi.advanceTimersByTime(32);
      });

      expect(document.activeElement).toBe(term.textarea);
      expect(shellHeader.getAttribute('data-mobile-collapsed')).toBe('true');
      expect(shellHeader.className).toContain('hidden');
      expect(shellHeader.className).toContain('md:block');

      expect(touchbar.getAttribute('data-compact-mode')).toBe('keyboard-single-row');
      expect(screen.getByTestId('shell-touchbar-row-0')).toBeTruthy();
      expect(screen.queryByTestId('shell-touchbar-row-1')).toBeNull();
      expect(screen.queryByTestId('shell-key-enter')).toBeNull();
      expect(screen.getByTestId('shell-key-esc')).toBeTruthy();
      expect(screen.getByTestId('shell-key-ctrl')).toBeTruthy();
      expect(screen.getByTestId('shell-key-ctrl-c')).toBeTruthy();
      expect(screen.getByTestId('shell-key-up')).toBeTruthy();
      expect(screen.getByTestId('shell-key-keyboard')).toBeTruthy();

      // 4. Native OS keyboard dismissal (`delete root.dataset.keyboardOpen` while textarea still had focus)
      // restores ShellHeader + 2-row TouchBar AND blurs the hidden textarea so the next KB tap re-opens cleanly.
      await act(async () => {
        delete document.documentElement.dataset.keyboardOpen;
        await Promise.resolve();
        vi.advanceTimersByTime(32);
      });

      expect(shellHeader.getAttribute('data-mobile-collapsed')).toBeNull();
      expect(touchbar.getAttribute('data-compact-mode')).toBe('standard');
      expect(screen.getByTestId('shell-touchbar-row-1')).toBeTruthy();
      expect(document.activeElement).not.toBe(term.textarea);
    } finally {
      delete document.documentElement.dataset.keyboardOpen;
    }
  });

  it('tracks selection state and surfaces copied vs failed feedback in ShellCopyOverlay', async () => {
    render(
      <ShellCopyOverlay
        snapshot={{
          text: 'first line\n9WQ22-AH3TN\nlast line',
          loadedFrom: 10,
          totalLines: 60,
          pages: 1,
        }}
        onLoadMore={() => {}}
        onClose={() => {}}
      />,
    );

    const confirmBtn = screen.getByTestId('shell-copy-confirm');
    expect(confirmBtn.getAttribute('data-has-selection')).toBeNull();
    expect(confirmBtn.getAttribute('data-copy-state')).toBe('idle');
    expect(confirmBtn.textContent).toMatch(/copy all/i);

    const pre = screen.getByTestId('shell-copy-content').querySelector('pre')!;
    const range = document.createRange();
    range.setStart(pre.firstChild!, 11);
    range.setEnd(pre.firstChild!, 22);
    const domSelection = window.getSelection();
    domSelection?.removeAllRanges();
    domSelection?.addRange(range);
    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
    });

    expect(confirmBtn.getAttribute('data-has-selection')).toBe('true');
    expect(confirmBtn.textContent).toMatch(/copy selected/i);

    await act(async () => {
      fireEvent.click(confirmBtn);
      await Promise.resolve();
    });
    expect(clipboardWrites).toEqual(['9WQ22-AH3TN']);
    expect(confirmBtn.getAttribute('data-copy-state')).toBe('copied');

    act(() => {
      vi.advanceTimersByTime(1250);
    });
    expect(confirmBtn.getAttribute('data-copy-state')).toBe('idle');

    clipboardCopyState.ok = false;
    await act(async () => {
      fireEvent.click(confirmBtn);
      await Promise.resolve();
    });
    expect(confirmBtn.getAttribute('data-copy-state')).toBe('failed');
    expect(confirmBtn.textContent).toMatch(/copy failed/i);

    act(() => {
      vi.advanceTimersByTime(2050);
    });
    expect(confirmBtn.getAttribute('data-copy-state')).toBe('idle');
    domSelection?.removeAllRanges();
  });
});
