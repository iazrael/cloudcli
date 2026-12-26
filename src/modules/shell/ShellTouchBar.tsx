/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Sources:
 *   - src/frontend/src/components/TouchBar/TouchBar.tsx
 *   - src/frontend/src/components/TouchBar/defaultKeys.ts
 *
 * Local adaptations for CloudCLI:
 *   - Removed SpeechRecognition voice dictation and implicit clipboard image upload.
 *   - Responsive 8-column grid fits down to 320 CSS px without horizontal overflow, with >=44px touch targets.
 *   - Wired sticky `Ctrl` and `Alt` modifiers, `applicationCursorKeysMode` arrows, keyboard toggle, and expandable low-frequency row.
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
import { ChevronDown, ChevronUp, Keyboard, MoreHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { encodeTerminalKeyCombo } from '@/modules/shell/utils/shellKeyEncoding';
import type { ShellModifiers } from '@/shared/types';

const SWIPE_CANCEL_THRESHOLD_PX = 10;
const KEY_REPEAT_DELAY_MS = 400;
const KEY_REPEAT_INTERVAL_MS = 80;
const REPEATABLE_BASE_KEYS = new Set(['Up', 'Down', 'Left', 'Right']);

type TouchBarKeyLook = 'plain' | 'accent' | 'danger' | 'modifier';

type TouchBarKeySpec = {
  id: string;
  label: string;
  baseKey?: string;
  rawSequence?: string;
  modifier?: 'ctrl' | 'alt';
  action?: 'copy' | 'paste' | 'keyboard' | 'more' | 'collapse';
  look?: TouchBarKeyLook;
  colSpan?: 1 | 2;
  ariaLabelKey?: string;
  defaultAriaLabel: string;
};

const PRIMARY_ROW_1: readonly TouchBarKeySpec[] = [
  { id: 'esc', label: 'Esc', baseKey: 'Escape', defaultAriaLabel: 'Escape' },
  { id: 'tab', label: 'Tab', baseKey: 'Tab', defaultAriaLabel: 'Tab' },
  { id: 'ctrl', label: 'Ctrl', modifier: 'ctrl', look: 'modifier', defaultAriaLabel: 'Control modifier' },
  { id: 'alt', label: 'Alt', modifier: 'alt', look: 'modifier', defaultAriaLabel: 'Alt modifier' },
  { id: 'left', label: '←', baseKey: 'Left', defaultAriaLabel: 'Arrow Left' },
  { id: 'down', label: '↓', baseKey: 'Down', defaultAriaLabel: 'Arrow Down' },
  { id: 'up', label: '↑', baseKey: 'Up', defaultAriaLabel: 'Arrow Up' },
  { id: 'right', label: '→', baseKey: 'Right', defaultAriaLabel: 'Arrow Right' },
];

const PRIMARY_ROW_2: readonly TouchBarKeySpec[] = [
  { id: 'copy', label: 'Copy', action: 'copy', ariaLabelKey: 'shell.touchBar.copy', defaultAriaLabel: 'Copy' },
  { id: 'paste', label: 'Paste', action: 'paste', ariaLabelKey: 'shell.touchBar.paste', defaultAriaLabel: 'Paste' },
  { id: 'ctrl-c', label: '^C', rawSequence: '\x03', look: 'danger', defaultAriaLabel: 'Ctrl+C interrupt' },
  { id: 'shift-tab', label: '⇧Tab', baseKey: 'ShiftTab', defaultAriaLabel: 'Shift+Tab' },
  { id: 'enter', label: '↵', baseKey: 'Enter', look: 'accent', colSpan: 2, defaultAriaLabel: 'Enter' },
  { id: 'keyboard', label: 'KB', action: 'keyboard', ariaLabelKey: 'shell.touchBar.keyboard', defaultAriaLabel: 'Toggle keyboard' },
  { id: 'more', label: '⋯', action: 'more', ariaLabelKey: 'shell.touchBar.more', defaultAriaLabel: 'More terminal keys' },
];

const EXTRA_ROW_3: readonly TouchBarKeySpec[] = [
  { id: 'ctrl-d', label: '^D', rawSequence: '\x04', defaultAriaLabel: 'Ctrl+D EOF' },
  { id: 'ctrl-z', label: '^Z', rawSequence: '\x1a', defaultAriaLabel: 'Ctrl+Z suspend' },
  { id: 'ctrl-l', label: '^L', rawSequence: '\x0c', defaultAriaLabel: 'Ctrl+L clear' },
  { id: 'home', label: 'Home', baseKey: 'Home', defaultAriaLabel: 'Home' },
  { id: 'end', label: 'End', baseKey: 'End', defaultAriaLabel: 'End' },
  { id: 'pgup', label: 'PgUp', baseKey: 'PageUp', defaultAriaLabel: 'Page Up' },
  { id: 'pgdn', label: 'PgDn', baseKey: 'PageDown', defaultAriaLabel: 'Page Down' },
  { id: 'collapse', label: 'Hide', action: 'collapse', ariaLabelKey: 'shell.touchBar.collapse', defaultAriaLabel: 'Collapse toolbar' },
];

const MINIMAL_ROW: readonly TouchBarKeySpec[] = [
  { id: 'esc', label: 'Esc', baseKey: 'Escape', defaultAriaLabel: 'Escape' },
  { id: 'tab', label: 'Tab', baseKey: 'Tab', defaultAriaLabel: 'Tab' },
  { id: 'ctrl-c', label: '^C', rawSequence: '\x03', look: 'danger', defaultAriaLabel: 'Ctrl+C' },
  { id: 'copy', label: 'Copy', action: 'copy', ariaLabelKey: 'shell.touchBar.copy', defaultAriaLabel: 'Copy' },
  { id: 'paste', label: 'Paste', action: 'paste', ariaLabelKey: 'shell.touchBar.paste', defaultAriaLabel: 'Paste' },
  { id: 'enter', label: '↵', baseKey: 'Enter', look: 'accent', colSpan: 2, defaultAriaLabel: 'Enter' },
  { id: 'keyboard', label: 'KB', action: 'keyboard', ariaLabelKey: 'shell.touchBar.keyboard', defaultAriaLabel: 'Toggle keyboard' },
];

type ShellTouchBarProps = {
  isConnected: boolean;
  minimal?: boolean;
  modifiers: ShellModifiers;
  keyboardOpen: boolean;
  getApplicationCursorKeysMode: () => boolean;
  onToggleModifier: (modifier: 'ctrl' | 'alt') => void;
  onClearModifiers: () => void;
  onSendSequence: (sequence: string) => void;
  onCopy: () => void;
  onPaste: () => void;
  onToggleKeyboard: () => void;
  onRefocusIfKeyboardOpen: () => void;
};

/** Rendered by Shell below the terminal canvas on touch/mobile viewports to provide thumb-sized special keys, sticky modifiers, copy/paste, and soft-keyboard control without horizontal scrolling. */
export default function ShellTouchBar({
  isConnected,
  minimal = false,
  modifiers,
  keyboardOpen,
  getApplicationCursorKeysMode,
  onToggleModifier,
  onClearModifiers,
  onSendSequence,
  onCopy,
  onPaste,
  onToggleKeyboard,
  onRefocusIfKeyboardOpen,
}: ShellTouchBarProps) {
  const { t } = useTranslation('chat');
  // Controls whether the secondary low-frequency row (^D/^Z/^L/Home/End/PgUp/PgDn) is expanded.
  const [moreExpanded, setMoreExpanded] = useState(false);
  // Allows collapsing the TouchBar down to a slim pill handle on tight landscape screens while keeping 1-tap restore.
  const [collapsed, setCollapsed] = useState(false);
  // Tracks whether the current device/viewport uses touch or a narrow mobile screen so desktop layouts remain clean.
  const [isTouchOrNarrowViewport, setIsTouchOrNarrowViewport] = useState(() => {
    if (typeof window === 'undefined') {
      return false;
    }
    return (
      window.innerWidth < 768 ||
      navigator.maxTouchPoints > 0 ||
      window.matchMedia?.('(pointer: coarse)')?.matches === true
    );
  });

  const repeatTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const touchHandledRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const updateViewportEligibility = () => {
      const eligible =
        window.innerWidth < 768 ||
        navigator.maxTouchPoints > 0 ||
        window.matchMedia?.('(pointer: coarse)')?.matches === true;
      setIsTouchOrNarrowViewport(eligible);
    };
    window.addEventListener('resize', updateViewportEligibility);
    return () => window.removeEventListener('resize', updateViewportEligibility);
  }, []);

  const clearRepeat = useCallback(() => {
    if (repeatTimerRef.current) {
      clearTimeout(repeatTimerRef.current);
      repeatTimerRef.current = null;
    }
    if (repeatIntervalRef.current) {
      clearInterval(repeatIntervalRef.current);
      repeatIntervalRef.current = null;
    }
  }, []);

  useEffect(() => clearRepeat, [clearRepeat]);

  const resolveKeySequence = useCallback(
    (spec: TouchBarKeySpec): string | null => {
      if (spec.modifier || spec.action) {
        return null;
      }
      if (spec.rawSequence) {
        return modifiers.alt ? `\x1b${spec.rawSequence}` : spec.rawSequence;
      }
      if (spec.baseKey) {
        return encodeTerminalKeyCombo(spec.baseKey, modifiers, {
          applicationCursorKeysMode: getApplicationCursorKeysMode(),
        });
      }
      return null;
    },
    [getApplicationCursorKeysMode, modifiers],
  );

  const executeKeySpec = useCallback(
    (spec: TouchBarKeySpec) => {
      if (spec.action === 'keyboard') {
        onToggleKeyboard();
        return;
      }
      if (spec.action === 'more') {
        setMoreExpanded((prev) => !prev);
        return;
      }
      if (spec.action === 'collapse') {
        setCollapsed(true);
        return;
      }
      if (spec.action === 'copy') {
        onCopy();
        return;
      }
      if (!isConnected) {
        return;
      }
      if (spec.action === 'paste') {
        onPaste();
        return;
      }
      if (spec.modifier) {
        onToggleModifier(spec.modifier);
        return;
      }

      const sequence = resolveKeySequence(spec);
      if (!sequence) {
        return;
      }

      onSendSequence(sequence);
      if (modifiers.ctrl || modifiers.alt || modifiers.shift) {
        onClearModifiers();
      }
      onRefocusIfKeyboardOpen();
    },
    [
      isConnected,
      modifiers.alt,
      modifiers.ctrl,
      modifiers.shift,
      onClearModifiers,
      onCopy,
      onPaste,
      onRefocusIfKeyboardOpen,
      onSendSequence,
      onToggleKeyboard,
      onToggleModifier,
      resolveKeySequence,
    ],
  );

  const startKeyRepeat = useCallback(
    (spec: TouchBarKeySpec) => {
      if (!isConnected || !spec.baseKey || !REPEATABLE_BASE_KEYS.has(spec.baseKey)) {
        return;
      }
      clearRepeat();
      repeatTimerRef.current = setTimeout(() => {
        repeatIntervalRef.current = setInterval(() => {
          const seq = resolveKeySequence(spec);
          if (seq) {
            onSendSequence(seq);
          }
        }, KEY_REPEAT_INTERVAL_MS);
      }, KEY_REPEAT_DELAY_MS);
    },
    [clearRepeat, isConnected, onSendSequence, resolveKeySequence],
  );

  if (!isTouchOrNarrowViewport) {
    return null;
  }

  if (collapsed) {
    return (
      <div
        data-testid="shell-touchbar-collapsed"
        className="shrink-0 select-none border-t border-border bg-card/95 px-2 pt-1 backdrop-blur-sm"
        style={{
          paddingBottom: keyboardOpen
            ? '4px'
            : 'max(6px, env(safe-area-inset-bottom, 0px))',
        }}
      >
        <button
          type="button"
          data-testid="shell-touchbar-expand"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setCollapsed(false)}
          aria-label={t('shell.touchBar.expand', { defaultValue: 'Expand terminal shortcuts' })}
          className="mx-auto flex min-h-[32px] w-full max-w-xs items-center justify-center gap-1 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('shell.touchBar.expandLabel', { defaultValue: 'Shortcuts' })}</span>
        </button>
      </div>
    );
  }

  const renderButton = (spec: TouchBarKeySpec) => {
    const isModifierActive =
      (spec.modifier === 'ctrl' && modifiers.ctrl) ||
      (spec.modifier === 'alt' && modifiers.alt);
    const isToggleActive =
      isModifierActive ||
      (spec.action === 'keyboard' && keyboardOpen) ||
      (spec.action === 'more' && moreExpanded);
    const requiresConnection =
      spec.action !== 'copy' &&
      spec.action !== 'keyboard' &&
      spec.action !== 'more' &&
      spec.action !== 'collapse';
    const isDisabled = requiresConnection && !isConnected;

    let colorClasses =
      'border-border bg-muted/80 text-foreground hover:bg-muted active:bg-blue-600 active:text-white';
    if (isToggleActive) {
      colorClasses = 'border-blue-500 bg-blue-600 text-white shadow-sm';
    } else if (spec.look === 'accent') {
      colorClasses =
        'border-blue-600 bg-blue-600 text-white hover:bg-blue-500 active:bg-blue-700';
    } else if (spec.look === 'danger') {
      colorClasses =
        'border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20 active:bg-red-600 active:text-white';
    }

    const localizedLabel =
      spec.action === 'copy'
        ? t('shell.touchBar.copyShort', { defaultValue: 'Copy' })
        : spec.action === 'paste'
          ? t('shell.touchBar.pasteShort', { defaultValue: 'Paste' })
          : spec.label;

    const ariaLabel = spec.ariaLabelKey
      ? t(spec.ariaLabelKey, { defaultValue: spec.defaultAriaLabel })
      : spec.defaultAriaLabel;

    return (
      <button
        key={spec.id}
        type="button"
        data-testid={`shell-key-${spec.id}`}
        disabled={isDisabled}
        aria-label={ariaLabel}
        aria-pressed={
          spec.modifier || spec.action === 'keyboard' || spec.action === 'more'
            ? isToggleActive
            : undefined
        }
        style={spec.colSpan === 2 ? { gridColumn: 'span 2 / span 2' } : undefined}
        onMouseDown={(event) => {
          event.preventDefault();
          startKeyRepeat(spec);
        }}
        onMouseUp={clearRepeat}
        onMouseLeave={clearRepeat}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          if (touch) {
            touchStartRef.current = { x: touch.clientX, y: touch.clientY };
          }
          startKeyRepeat(spec);
        }}
        onTouchEnd={(event) => {
          event.preventDefault();
          clearRepeat();
          const start = touchStartRef.current;
          const end = event.changedTouches[0];
          touchStartRef.current = null;
          if (start && end) {
            const dx = Math.abs(end.clientX - start.x);
            const dy = Math.abs(end.clientY - start.y);
            if (dx > SWIPE_CANCEL_THRESHOLD_PX || dy > SWIPE_CANCEL_THRESHOLD_PX) {
              return;
            }
          }
          touchHandledRef.current = true;
          executeKeySpec(spec);
        }}
        onTouchCancel={() => {
          touchStartRef.current = null;
          clearRepeat();
        }}
        onClick={() => {
          if (touchHandledRef.current) {
            touchHandledRef.current = false;
            return;
          }
          executeKeySpec(spec);
        }}
        className={`relative flex min-h-[44px] min-w-0 select-none items-center justify-center rounded-md border px-1 text-xs font-semibold leading-none transition-transform active:translate-y-px disabled:cursor-not-allowed disabled:opacity-40 ${colorClasses}`}
      >
        {spec.action === 'keyboard' ? (
          <Keyboard className="h-4 w-4" aria-hidden="true" />
        ) : spec.action === 'more' ? (
          <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
        ) : spec.action === 'collapse' ? (
          <ChevronDown className="h-4 w-4" aria-hidden="true" />
        ) : (
          <span className="truncate">{localizedLabel}</span>
        )}
        {isModifierActive && (
          <span
            aria-hidden="true"
            className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-white"
          />
        )}
      </button>
    );
  };

  const rows = minimal
    ? [MINIMAL_ROW]
    : moreExpanded
      ? [PRIMARY_ROW_1, PRIMARY_ROW_2, EXTRA_ROW_3]
      : [PRIMARY_ROW_1, PRIMARY_ROW_2];

  return (
    <div
      data-testid="shell-touchbar"
      data-keyboard-open={keyboardOpen || undefined}
      className="shrink-0 select-none border-t border-border bg-card/95 px-1.5 pt-1.5 backdrop-blur-sm"
      style={{
        paddingBottom: keyboardOpen
          ? '4px'
          : 'max(6px, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-1">
        {rows.map((rowSpecs, rowIdx) => (
          <div
            key={`touchbar-row-${rowIdx}`}
            className="grid grid-cols-8 gap-1"
          >
            {rowSpecs.map(renderButton)}
          </div>
        ))}
      </div>
    </div>
  );
}
