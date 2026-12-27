/*
 * Regression tests for the vendored @xterm/xterm 5.5.1 (fork branch
 * `5.5.0-ios-ime`, port of upstream PR #5836). Drives a REAL Terminal in
 * jsdom with the iOS Chinese-IME event order (upstream trace #5835 /
 * WebKit Bug 169209): keydown is a keyCode=229 sentinel, the real
 * character only appears ~25ms later as a composed insertText input
 * event, no keypress and no composition events fire.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { Terminal } from '@xterm/xterm';

vi.hoisted(() => {
  // xterm's color pipeline touches a canvas at import time; jsdom cannot
  // provide getContext and logs "Not implemented" on every run — replace
  // it with a quiet null return (xterm already handles the null fallback).
  const proto = (globalThis as { HTMLCanvasElement?: { prototype: { getContext?: unknown } } })
    .HTMLCanvasElement?.prototype;
  if (proto) {
    proto.getContext = function getContext(): null {
      return null;
    };
  }
});

describe('vendored xterm iOS IME input (keyCode 229 keyup fallback)', () => {
  let terminal: Terminal;
  let container: HTMLElement;
  let textarea: HTMLTextAreaElement;
  let received: string[];

  const fireKey = (type: 'keydown' | 'keyup', key: string, keyCode: number): void => {
    const ev = new KeyboardEvent(type, { key, bubbles: true, cancelable: true });
    // jsdom's KeyboardEvent does not derive keyCode/which from the init dict.
    Object.defineProperty(ev, 'keyCode', { value: keyCode });
    Object.defineProperty(ev, 'which', { value: keyCode });
    textarea.dispatchEvent(ev);
  };

  // iOS IME insertions arrive as composed input events; jsdom's InputEvent
  // may be unavailable, so fall back to a plain Event with hand-set fields.
  const fireInputInsert = (data: string, inputType = 'insertText'): void => {
    let ev: Event;
    try {
      ev = new InputEvent('input', { bubbles: true, composed: true, inputType, data });
    } catch {
      ev = new Event('input', { bubbles: true, composed: true });
      Object.defineProperty(ev, 'inputType', { value: inputType });
      Object.defineProperty(ev, 'data', { value: data });
    }
    textarea.dispatchEvent(ev);
  };

  beforeEach(() => {
    // xterm.open() registers a ResizeObserver on the container; jsdom lacks one.
    (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    terminal.open(container);
    textarea = terminal.textarea as HTMLTextAreaElement;
    received = [];
    terminal.onData((data) => received.push(data));
    textarea.focus();
  });

  afterEach(() => {
    terminal.dispose();
    container.remove();
    delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
  });

  it('delivers a plain space typed with the iOS Chinese IME (keyup fallback)', () => {
    fireKey('keydown', 'Space', 229);
    textarea.value = ' ';
    fireInputInsert(' ');
    // The pre-existing _inputEvent gate rejects the composed event, so the
    // space must NOT have been sent yet (that gate doubles as the dedup guard).
    assert.deepEqual(received, []);

    fireKey('keyup', 'Space', 32);
    assert.deepEqual(received, [' ']);
  });

  it('delivers a committed pinyin candidate exactly once', () => {
    fireKey('keydown', 'Unidentified', 229);
    textarea.value = '你好';
    fireInputInsert('你好');
    // iOS keyup for IME-committed keys carries keyCode 0 (trace #5835).
    fireKey('keyup', 'Unidentified', 0);
    assert.deepEqual(received, ['你好']);
  });

  it('delivers committed CJK punctuation from the timer fallback without keyup', async () => {
    fireKey('keydown', 'Unidentified', 229);
    textarea.value = '，';
    fireInputInsert('，');
    assert.deepEqual(received, []);
    // No keyup ever fires (e.g. focus lost); the setTimeout(0) flush covers it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(received, ['，']);
  });

  it('replaces the pending space with 。 on double space without duplicating', () => {
    // Normal desktop path: printable key goes straight through keydown.
    fireKey('keydown', 'a', 65);
    assert.deepEqual(received, ['a']);
    textarea.value = 'a';

    // First space commits through the pending-229 keyup path.
    fireKey('keydown', 'Space', 229);
    textarea.value = 'a ';
    fireInputInsert(' ');
    fireKey('keyup', 'Space', 32);
    assert.deepEqual(received, ['a', ' ']);

    // Double space: iOS deletes the just-typed space and inserts 。 via a
    // deleteContentBackward + insertText pair behind the same 229 keydown.
    fireKey('keydown', 'Space', 229);
    textarea.value = 'a。';
    fireInputInsert('', 'deleteContentBackward');
    fireInputInsert('。');
    fireKey('keyup', 'Space', 32);
    // The stale space is retracted with DEL before 。 so the shell sees the
    // same line the user does — never "a 。".
    assert.deepEqual(received, ['a', ' ', '\x7f。']);
  });
});
