/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Sources:
 *   - src/frontend/src/components/CustomKeysModal/keyCombo.ts
 *   - src/frontend/src/components/TouchBar/TouchBar.tsx
 *   - src/frontend/src/utils/sanitizeTerminalInput.ts
 *
 * Local adaptations for CloudCLI:
 *   - Added xterm `applicationCursorKeysMode` (DECCKM) SS3/CSI switching for arrows, Home, and End.
 *   - Added CJK IME composition guard and full Ctrl+symbol / Alt modifier synthesis without double-encoding.
 *   - Added multiline / control-character paste inspection and bracketed-paste breakout stripping.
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

import type { IClipboardProvider } from '@xterm/addon-clipboard';

import { EMPTY_SHELL_MODIFIERS } from '@/shared/constants';
import type { ShellLaunchMode, ShellModifiers } from '@/shared/types';

const CSI_TILDE: Record<string, string> = {
  Insert: '2',
  Delete: '3',
  PageUp: '5',
  PageDown: '6',
  F5: '15',
  F6: '17',
  F7: '18',
  F8: '19',
  F9: '20',
  F10: '21',
  F11: '23',
  F12: '24',
};

const SS3_LETTER: Record<string, string> = {
  F1: 'P',
  F2: 'Q',
  F3: 'R',
  F4: 'S',
};

const CSI_LETTER: Record<string, string> = {
  Up: 'A',
  Down: 'B',
  Right: 'C',
  Left: 'D',
  Home: 'H',
  End: 'F',
};

const REVERSE_CSI_LETTER: Record<string, string> = {
  A: 'Up',
  B: 'Down',
  C: 'Right',
  D: 'Left',
  H: 'Home',
  F: 'End',
};

const CTRL_SYMBOL_MAP: Record<string, string> = {
  '@': '\x00',
  ' ': '\x00',
  '2': '\x00',
  '[': '\x1b',
  '3': '\x1b',
  '\\': '\x1c',
  '4': '\x1c',
  ']': '\x1d',
  '5': '\x1d',
  '^': '\x1e',
  '6': '\x1e',
  _: '\x1f',
  '/': '\x1f',
  '7': '\x1f',
  '?': '\x7f',
  '8': '\x7f',
};

// Matches all C0/C1 control characters (including horizontal tab \x09, CR, LF, and ESC) plus DEL.
const PASTE_CONFIRM_CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f]/;

/**
 * Modifier parameter as defined in xterm CSI extensions:
 * 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0).
 */
function encodeModifierParam(modifiers: ShellModifiers): number {
  return 1 + (modifiers.shift ? 1 : 0) + (modifiers.alt ? 2 : 0) + (modifiers.ctrl ? 4 : 0);
}

function encodeCtrlCharacter(char: string): string | null {
  const code = char.charCodeAt(0);
  // Already a C0 control character (e.g. hardware Ctrl+C produced \x03): do not double-encode.
  if (code >= 1 && code <= 31) {
    return char;
  }
  if (/^[a-zA-Z]$/.test(char)) {
    return String.fromCharCode(char.toLowerCase().charCodeAt(0) - 96);
  }
  return CTRL_SYMBOL_MAP[char] ?? null;
}

/**
 * Encodes a named virtual or hardware key plus active sticky modifiers into the
 * exact byte sequence expected by the PTY, honoring xterm's DECCKM cursor mode.
 */
export function encodeTerminalKeyCombo(
  baseKey: string,
  modifiers: ShellModifiers = EMPTY_SHELL_MODIFIERS,
  options: { applicationCursorKeysMode?: boolean } = {},
): string {
  if (!baseKey) {
    return '';
  }

  const mod = encodeModifierParam(modifiers);

  if (baseKey === 'ShiftTab') {
    return modifiers.alt ? '\x1b\x1b[Z' : '\x1b[Z';
  }

  if (baseKey === 'Tab') {
    if (modifiers.shift && !modifiers.ctrl) {
      return modifiers.alt ? '\x1b\x1b[Z' : '\x1b[Z';
    }
    return modifiers.alt ? '\x1b\x09' : '\x09';
  }

  if (baseKey === 'Enter') {
    return modifiers.alt ? '\x1b\r' : '\r';
  }

  if (baseKey === 'Escape') {
    return modifiers.alt ? '\x1b\x1b' : '\x1b';
  }

  if (baseKey === 'Backspace') {
    const base = modifiers.ctrl ? '\x08' : '\x7f';
    return modifiers.alt ? `\x1b${base}` : base;
  }

  if (baseKey === 'Space') {
    const base = modifiers.ctrl ? '\x00' : ' ';
    return modifiers.alt ? `\x1b${base}` : base;
  }

  if (CSI_TILDE[baseKey]) {
    const code = CSI_TILDE[baseKey];
    return mod === 1 ? `\x1b[${code}~` : `\x1b[${code};${mod}~`;
  }

  if (SS3_LETTER[baseKey]) {
    const letter = SS3_LETTER[baseKey];
    return mod === 1 ? `\x1bO${letter}` : `\x1b[1;${mod}${letter}`;
  }

  if (CSI_LETTER[baseKey]) {
    const letter = CSI_LETTER[baseKey];
    if (mod === 1) {
      return options.applicationCursorKeysMode ? `\x1bO${letter}` : `\x1b[${letter}`;
    }
    return `\x1b[1;${mod}${letter}`;
  }

  if (baseKey.length === 1) {
    if (modifiers.ctrl) {
      const ctrlChar = encodeCtrlCharacter(baseKey);
      if (ctrlChar !== null) {
        return modifiers.alt ? `\x1b${ctrlChar}` : ctrlChar;
      }
    }
    const cased =
      modifiers.shift && /^[a-z]$/.test(baseKey) ? baseKey.toUpperCase() : baseKey;
    return modifiers.alt ? `\x1b${cased}` : cased;
  }

  return modifiers.alt ? `\x1b${baseKey}` : baseKey;
}

/**
 * Applies active TouchBar sticky modifiers (`Ctrl`, `Alt`, `Shift`) to raw data
 * emitted by xterm's `onData`, leaving CJK IME composition untouched.
 */
export function applyModifiersToTerminalData(
  data: string,
  modifiers: ShellModifiers,
  options: { isComposing?: boolean; applicationCursorKeysMode?: boolean } = {},
): { output: string; consumedModifiers: boolean } {
  if (!data || options.isComposing) {
    return { output: data, consumedModifiers: false };
  }

  if (!modifiers.ctrl && !modifiers.alt && !modifiers.shift) {
    return { output: data, consumedModifiers: false };
  }

  // Non-ASCII characters (e.g. committed Chinese/CJK text from IME) must never be
  // mangled into control bytes by a lingering sticky Ctrl modifier.
  if (data.charCodeAt(0) > 0x7f) {
    return { output: data, consumedModifiers: false };
  }

  // Unmodified arrow / Home / End sequence arriving from keyboard while sticky modifiers are armed.
  const navMatch = data.match(/^\x1b(?:\[|O)([ABCDHF])$/);
  if (navMatch?.[1]) {
    const keyName = REVERSE_CSI_LETTER[navMatch[1]];
    if (keyName) {
      return {
        output: encodeTerminalKeyCombo(keyName, modifiers, {
          applicationCursorKeysMode: options.applicationCursorKeysMode,
        }),
        consumedModifiers: true,
      };
    }
  }

  if (data === '\t') {
    return {
      output: encodeTerminalKeyCombo('Tab', modifiers),
      consumedModifiers: true,
    };
  }

  if (data.length === 1) {
    return {
      output: encodeTerminalKeyCombo(data, modifiers),
      consumedModifiers: true,
    };
  }

  if (modifiers.alt && !data.startsWith('\x1b')) {
    return {
      output: `\x1b${data}`,
      consumedModifiers: true,
    };
  }

  return { output: data, consumedModifiers: true };
}

function describeControlCode(char: string): string {
  const code = char.charCodeAt(0);
  if (char === '\x1b') return 'ESC';
  if (char === '\t') return 'TAB';
  if (char === '\r') return 'CR';
  if (char === '\n') return 'LF';
  if (char === '\x7f') return 'DEL';
  if (code >= 0 && code <= 31) {
    return `^${String.fromCharCode(code + 64)}`;
  }
  return `0x${code.toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Returns true when pasted text spans multiple lines or carries control/escape
 * characters that warrant user preview and explicit confirmation before sending.
 */
export function requiresPasteConfirmation(text: string): boolean {
  if (!text) {
    return false;
  }
  return PASTE_CONFIRM_CONTROL_REGEX.test(text);
}

/**
 * Formats clipboard text for human inspection in the paste confirmation dialog,
 * surfacing hidden control sequences (`ESC`, `^C`, `CR`, etc.) visibly.
 */
export function buildPastePreviewSummary(text: string): {
  previewText: string;
  lineCount: number;
  controlTokens: string[];
  hasNonNewlineControls: boolean;
} {
  const tokenSet = new Set<string>();
  let hasNonNewlineControls = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const code = ch.charCodeAt(0);
    if (ch === '\n' || ch === '\r') {
      continue;
    }
    if ((code >= 0 && code < 32) || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      hasNonNewlineControls = true;
      tokenSet.add(describeControlCode(ch));
    }
  }

  const normalizedLines = text.split(/\r\n|\r|\n/);
  const visibleLines = normalizedLines.map((line) =>
    line.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, (ch) => `[${describeControlCode(ch)}]`),
  );

  return {
    previewText: visibleLines.join('\n'),
    lineCount: normalizedLines.length,
    controlTokens: Array.from(tokenSet),
    hasNonNewlineControls,
  };
}

const BRACKETED_PASTE_MARKER_REGEX = /(?:\x1b\[|\x9b)0*20[01](?:;[0-9;]*)?~/g;

export const MAX_OSC_CLIPBOARD_LENGTH = 65_536;

/**
 * Prepares plain text for PTY delivery, preserving xterm bracketed-paste
 * semantics without appending a trailing Enter and iteratively stripping embedded
 * 7-bit/8-bit bracket markers so nested clipboard payloads cannot escape bracketed mode.
 */
export function prepareTerminalPastePayload(
  text: string,
  bracketedPasteMode: boolean,
): string {
  if (!text) {
    return '';
  }

  const terminalNormalized = text.replace(/\r?\n/g, '\r');
  if (!bracketedPasteMode) {
    return terminalNormalized;
  }

  let safeBody = terminalNormalized;
  let previous = '';
  while (safeBody !== previous) {
    previous = safeBody;
    safeBody = safeBody.replace(BRACKETED_PASTE_MARKER_REGEX, '');
  }
  return `\x1b[200~${safeBody}\x1b[201~`;
}

/**
 * Formats an OSC 52 clipboard candidate as a single-line escaped preview so the
 * user can inspect what the terminal asked to copy before approving it.
 */
export function formatOscClipboardPreview(text: string, maxChars = 64): string {
  if (!text) {
    return '';
  }
  const singleLine = text.replace(/[\x00-\x1f\x7f-\x9f]/g, (ch) => {
    if (ch === '\t') return '\\t';
    if (ch === '\r') return '\\r';
    if (ch === '\n') return '\\n';
    return `[${describeControlCode(ch)}]`;
  });
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxChars)}…`;
}

/**
 * Creates an OSC 52 clipboard provider that unconditionally denies clipboard read
 * queries (`OSC 52;c;?`), drops oversized payloads (>64 KiB), and restricts write
 * authorization prompts strictly to `command` (login / one-shot CLI) launches.
 */
export function createSafeOscClipboardProvider(options: {
  getMode: () => ShellLaunchMode;
  onAuthorizedWriteCandidate?: (text: string) => void;
}): IClipboardProvider {
  return {
    readText: async () => '',
    writeText: async (selection, text) => {
      if (selection !== 'c' || !text || text.length > MAX_OSC_CLIPBOARD_LENGTH) {
        return;
      }
      if (options.getMode() !== 'command') {
        return;
      }
      options.onAuthorizedWriteCandidate?.(text);
    },
  };
}
