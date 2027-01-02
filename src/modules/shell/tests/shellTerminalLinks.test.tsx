import React from 'react';
import { Terminal } from '@xterm/xterm';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ShellCopyOverlay from '@/modules/shell/modals/ShellCopyOverlay';
import ShellLinkActionBar from '@/modules/shell/ShellLinkActionBar';
import {
  extractTerminalLinksInRange,
  openTerminalLinkSafely,
  resolveTerminalLinkAtClientPoint,
  sanitizeTerminalHttpUrl,
  splitTextWithHttpUrls,
} from '@/modules/shell/utils/shellTerminalLinks';
import { installShellTouchAndScrollController } from '@/modules/shell/utils/shellTouchScrollController';

const { clipboardWrites, clipboardCopyState } = vi.hoisted(() => {
  const proto = (globalThis as { HTMLCanvasElement?: { prototype: { getContext?: unknown } } })
    .HTMLCanvasElement?.prototype;
  if (proto) {
    proto.getContext = function getContext(): null {
      return null;
    };
  }
  return {
    clipboardWrites: [] as string[],
    clipboardCopyState: { ok: true },
  };
});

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

function writeTerminalAsync(terminal: Terminal, payload: string): Promise<void> {
  return new Promise((resolve) => {
    terminal.write(payload, resolve);
  });
}

function mockScreenGeometry(terminal: Terminal, cellWidth: number, cellHeight: number): void {
  const screenEl = terminal.element?.querySelector<HTMLElement>('.xterm-screen');
  if (!screenEl) {
    throw new Error('Expected .xterm-screen element after Terminal.open');
  }
  vi.spyOn(screenEl, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    right: terminal.cols * cellWidth,
    bottom: terminal.rows * cellHeight,
    width: terminal.cols * cellWidth,
    height: terminal.rows * cellHeight,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
}

function dispatchTouchEvent(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend',
  point: { clientX: number; clientY: number },
): void {
  const touch = {
    identifier: 1,
    target,
    clientX: point.clientX,
    clientY: point.clientY,
    pageX: point.clientX,
    pageY: point.clientY,
    screenX: point.clientX,
    screenY: point.clientY,
  };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', {
    value: type === 'touchend' ? [] : [touch],
    configurable: true,
  });
  Object.defineProperty(event, 'changedTouches', {
    value: [touch],
    configurable: true,
  });
  target.dispatchEvent(event);
}

describe('shellTerminalLinks', () => {
  let terminal: Terminal | null = null;
  let container: HTMLDivElement | null = null;
  const originalResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;

  beforeEach(() => {
    clipboardWrites.length = 0;
    clipboardCopyState.ok = true;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  });

  afterEach(() => {
    terminal?.dispose();
    terminal = null;
    container?.remove();
    container = null;
    if (originalResizeObserver === undefined) {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    } else {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalResizeObserver;
    }
    vi.restoreAllMocks();
  });

  it('sanitizes HTTP(S) URLs strictly and trims trailing punctuation/unmatched brackets', () => {
    const oauthUrl =
      'https://accounts.google.com/v3/signin/continue?plt=AKgnsbv&continue=https://developers.google.com/auth&sarp=1';
    expect(sanitizeTerminalHttpUrl(oauthUrl)).toBe(oauthUrl);
    expect(sanitizeTerminalHttpUrl('http://localhost:3030/shell')).toBe('http://localhost:3030/shell');
    expect(sanitizeTerminalHttpUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeTerminalHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeTerminalHttpUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeTerminalHttpUrl('https://example.com/\u0007evil')).toBeNull();

    const segments = splitTextWithHttpUrls(
      'Open (https://example.com/docs(v2)) or https://example.com/end.',
    );
    expect(segments.filter((seg) => seg.kind === 'link').map((seg) => seg.href)).toEqual([
      'https://example.com/docs(v2)',
      'https://example.com/end',
    ]);
  });

  it('resolves hard-wrapped multi-line OSC 8 links intact at any line and deduplicates without fragments', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    terminal = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
    terminal.open(container);
    mockScreenGeometry(terminal, 10, 20);

    const fullOauthUrl =
      'https://accounts.google.com/v3/signin/continue?plt=AKgnsbvAmRjTpl8ed0&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1';

    await writeTerminalAsync(
      terminal,
      `Please verify your account:\r\n` +
        `\x1b]8;;${fullOauthUrl}\x07` +
        `https://accounts.google.com/v3/signin/\r\n` +
        `continue?plt=\r\n` +
        `AKgnsbvAmRjTpl8ed0&continue=\r\n` +
        `https://developers.google.com/\r\n` +
        `gemini-code-assist/auth/\x1b]8;;\x07\r\n` +
        `Done.`,
    );

    // Row 0 is plain text header -> no link.
    expect(resolveTerminalLinkAtClientPoint(terminal, 45, 10)).toBeNull();
    // Row 1 (first OSC 8 line) -> full URL.
    expect(resolveTerminalLinkAtClientPoint(terminal, 45, 30)).toBe(fullOauthUrl);
    // Row 2 ("continue?plt=" after hard line break) -> still resolves full OSC 8 URL.
    expect(resolveTerminalLinkAtClientPoint(terminal, 25, 50)).toBe(fullOauthUrl);
    // Row 4 ("https://developers.google.com/" nested substring) -> still resolves full OSC 8 URL.
    expect(resolveTerminalLinkAtClientPoint(terminal, 45, 90)).toBe(fullOauthUrl);
    // Row 6 ("Done.") -> no link.
    expect(resolveTerminalLinkAtClientPoint(terminal, 15, 130)).toBeNull();

    // Buffer extraction must return only the single full OSC 8 URL, never truncated plain fragments.
    expect(extractTerminalLinksInRange(terminal, 0, terminal.buffer.active.length)).toEqual([
      fullOauthUrl,
    ]);
  });

  it('resolves soft-wrapped plain-text URLs across lines on narrow screens', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    terminal = new Terminal({ cols: 24, rows: 10, allowProposedApi: true });
    terminal.open(container);
    mockScreenGeometry(terminal, 10, 20);

    const longPlainUrl = 'https://example.com/oauth/callback?code=1234567890abcdef&state=xyz';
    await writeTerminalAsync(terminal, `Visit ${longPlainUrl}`);

    // First wrapped line after "Visit " (col 8, row 0).
    expect(resolveTerminalLinkAtClientPoint(terminal, 85, 10)).toBe(longPlainUrl);
    // Second wrapped line (col 4, row 1).
    expect(resolveTerminalLinkAtClientPoint(terminal, 45, 30)).toBe(longPlainUrl);
    // Third wrapped line (col 2, row 2).
    expect(resolveTerminalLinkAtClientPoint(terminal, 25, 50)).toBe(longPlainUrl);
    // Prefix text "Visit" (col 1, row 0) is not part of the link.
    expect(resolveTerminalLinkAtClientPoint(terminal, 15, 10)).toBeNull();

    expect(extractTerminalLinksInRange(terminal, 0, terminal.buffer.active.length)).toEqual([
      longPlainUrl,
    ]);
  });

  it('routes mobile touch taps on a link to onTapLink without opening keyboard, while non-link taps still focus', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    terminal = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    terminal.open(container);
    mockScreenGeometry(terminal, 10, 20);

    const url = 'https://example.com/verify?token=abc';
    await writeTerminalAsync(terminal, `${url}\r\nplain prompt line`);

    const onTapLink = vi.fn();
    const onTapTerminalWithoutLink = vi.fn();
    const helperTextarea = terminal.textarea ?? null;
    const focusSpy = vi.spyOn(helperTextarea!, 'focus');

    const controller = installShellTouchAndScrollController({
      terminalContainer: container,
      terminal,
      helperTextarea,
      getFontSize: () => 14,
      onPinchFontSize: vi.fn(),
      onLongPressCopy: vi.fn(),
      onTapLink,
      onTapTerminalWithoutLink,
      onScrollUiChange: vi.fn(),
    });

    const screenEl = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;

    // Tap directly on row 0 link -> invokes onTapLink and skips focusing helperTextarea.
    dispatchTouchEvent(screenEl, 'touchstart', { clientX: 55, clientY: 10 });
    dispatchTouchEvent(screenEl, 'touchend', { clientX: 55, clientY: 10 });
    expect(onTapLink).toHaveBeenCalledTimes(1);
    expect(onTapLink).toHaveBeenCalledWith(url);
    expect(focusSpy).not.toHaveBeenCalled();

    // Drag gesture starting on link -> scrolls instead of triggering link bar.
    dispatchTouchEvent(screenEl, 'touchstart', { clientX: 55, clientY: 10 });
    dispatchTouchEvent(screenEl, 'touchmove', { clientX: 55, clientY: 45 });
    dispatchTouchEvent(screenEl, 'touchend', { clientX: 55, clientY: 45 });
    expect(onTapLink).toHaveBeenCalledTimes(1);

    // Tap on row 1 plain text -> clears link bar and focuses textarea.
    dispatchTouchEvent(screenEl, 'touchstart', { clientX: 25, clientY: 30 });
    dispatchTouchEvent(screenEl, 'touchend', { clientX: 25, clientY: 30 });
    expect(onTapTerminalWithoutLink).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalled();

    controller.dispose();
  });

  it('opens desktop links with noopener/noreferrer and blocks non-http protocols', () => {
    const fakePopup = { opener: window as Window | null };
    const openSpy = vi
      .spyOn(window, 'open')
      .mockReturnValue(fakePopup as unknown as Window);

    expect(openTerminalLinkSafely('https://example.com/auth')).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.com/auth',
      '_blank',
      'noopener,noreferrer',
    );
    expect(fakePopup.opener).toBeNull();

    openSpy.mockClear();
    expect(openTerminalLinkSafely('javascript:alert(1)')).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('renders ShellLinkActionBar with native anchor, copy feedback, and Escape dismiss', async () => {
    const onClose = vi.fn();
    const url = 'https://accounts.google.com/v3/signin?continue=https://example.com';

    render(<ShellLinkActionBar url={url} onClose={onClose} />);

    expect(screen.getByTestId('shell-link-action-host').textContent).toBe('accounts.google.com');
    const openAnchor = screen.getByTestId('shell-link-action-open');
    expect(openAnchor.tagName).toBe('A');
    expect(openAnchor.getAttribute('href')).toBe(url);
    expect(openAnchor.getAttribute('target')).toBe('_blank');
    expect(openAnchor.getAttribute('rel')).toBe('noopener noreferrer');

    const copyBtn = screen.getByTestId('shell-link-action-copy');
    fireEvent.click(copyBtn);
    await vi.waitFor(() => {
      expect(copyBtn.getAttribute('data-copy-state')).toBe('copied');
    });
    expect(clipboardWrites).toEqual([url]);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lists detected links with expand toggle and renders inline anchors inside ShellCopyOverlay', async () => {
    const links = [
      'https://accounts.google.com/verify/latest',
      'https://docs.example.com/guide',
      'https://status.example.com/incidents',
    ];

    render(
      <ShellCopyOverlay
        snapshot={{
          totalLines: 3,
          loadedFrom: 0,
          text: 'Check https://docs.example.com/guide for details',
          pages: 1,
          links,
        }}
        onLoadMore={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('shell-copy-links')).toBeTruthy();
    expect(screen.getAllByTestId('shell-copy-link-item')).toHaveLength(2);

    fireEvent.click(screen.getByTestId('shell-copy-links-toggle'));
    expect(screen.getAllByTestId('shell-copy-link-item')).toHaveLength(3);

    const openAnchors = screen.getAllByTestId('shell-copy-link-open');
    expect(openAnchors[0]?.getAttribute('href')).toBe(links[0]);
    expect(openAnchors[0]?.getAttribute('target')).toBe('_blank');
    expect(openAnchors[0]?.getAttribute('rel')).toBe('noopener noreferrer');

    const copyButtons = screen.getAllByTestId('shell-copy-link-copy');
    fireEvent.click(copyButtons[0]!);
    await vi.waitFor(() => {
      expect(copyButtons[0]?.getAttribute('data-copy-state')).toBe('copied');
    });
    expect(clipboardWrites).toEqual([links[0]]);

    // Inline URL inside the <pre> text block is also clickable.
    const preLink = screen
      .getByTestId('shell-copy-content')
      .querySelector<HTMLAnchorElement>('pre a');
    expect(preLink).not.toBeNull();
    expect(preLink?.getAttribute('href')).toBe('https://docs.example.com/guide');
  });
});
