/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Sources:
 *   - src/frontend/src/components/TouchBar/TouchBar.tsx
 *   - src/frontend/src/components/TouchBar/defaultKeys.ts
 *
 * Local adaptations for CloudCLI:
 *   - Removed SpeechRecognition voice dictation and implicit clipboard image upload.
 *   - Low-profile monochrome keycaps (34px idle / 32px single-row while OS keyboard is open)
 *     fit down to 320 CSS px without horizontal overflow or descender clipping (`PgUp`/`PgDn`).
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
import { isTouchCapableEnvironment } from '@/shared/utils';

const SWIPE_CANCEL_THRESHOLD_PX = 10;
const KEY_REPEAT_DELAY_MS = 400;
const KEY_REPEAT_INTERVAL_MS = 80;
const REPEATABLE_BASE_KEYS = new Set(['Up', 'Down', 'Left', 'Right']);

type TouchBarKeySpec = {
  id: string;
  label: string;
  baseKey?: string;
  rawSequence?: string;
  modifier?: 'ctrl' | 'alt';
  action?: 'copy' | 'paste' | 'keyboard' | 'more' | 'collapse';
  colSpan?: 1 | 2;
  ariaLabelKey?: string;
  defaultAriaLabel: string;
};

const PRIMARY_ROW_1: readonly TouchBarKeySpec[] = [
  { id: 'esc', label: 'Esc', baseKey: 'Escape', defaultAriaLabel: 'Escape' },
  { id: 'tab', label: 'Tab', baseKey: 'Tab', defaultAriaLabel: 'Tab' },
  { id: 'ctrl', label: 'Ctrl', modifier: 'ctrl', defaultAriaLabel: 'Control modifier' },
  { id: 'alt', label: 'Alt', modifier: 'alt', defaultAriaLabel: 'Alt modifier' },
  { id: 'left', label: '←', baseKey: 'Left', defaultAriaLabel: 'Arrow Left' },
  { id: 'down', label: '↓', baseKey: 'Down', defaultAriaLabel: 'Arrow Down' },
  { id: 'up', label: '↑', baseKey: 'Up', defaultAriaLabel: 'Arrow Up' },
  { id: 'right', label: '→', baseKey: 'Right', defaultAriaLabel: 'Arrow Right' },
];

const PRIMARY_ROW_2: readonly TouchBarKeySpec[] = [
  { id: 'copy', label: 'Copy', action: 'copy', ariaLabelKey: 'shell.touchBar.copy', defaultAriaLabel: 'Copy' },
  { id: 'paste', label: 'Paste', action: 'paste', ariaLabelKey: 'shell.touchBar.paste', defaultAriaLabel: 'Paste' },
  { id: 'ctrl-c', label: '^C', rawSequence: '\x03', defaultAriaLabel: 'Ctrl+C interrupt' },
  { id: 'shift-tab', label: '⇧Tab', baseKey: 'ShiftTab', defaultAriaLabel: 'Shift+Tab' },
  { id: 'enter', label: '↵', baseKey: 'Enter', colSpan: 2, defaultAriaLabel: 'Enter' },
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

// Single-row accessory bar used while the mobile OS keyboard is open (the OS keyboard already provides Enter).
const KEYBOARD_OPEN_ROW: readonly TouchBarKeySpec[] = [
  { id: 'esc', label: 'Esc', baseKey: 'Escape', defaultAriaLabel: 'Escape' },
  { id: 'tab', label: 'Tab', baseKey: 'Tab', defaultAriaLabel: 'Tab' },
  { id: 'ctrl', label: 'Ctrl', modifier: 'ctrl', defaultAriaLabel: 'Control modifier' },
  { id: 'alt', label: 'Alt', modifier: 'alt', defaultAriaLabel: 'Alt modifier' },
  { id: 'ctrl-c', label: '^C', rawSequence: '\x03', defaultAriaLabel: 'Ctrl+C interrupt' },
  { id: 'left', label: '←', baseKey: 'Left', defaultAriaLabel: 'Arrow Left' },
  { id: 'down', label: '↓', baseKey: 'Down', defaultAriaLabel: 'Arrow Down' },
  { id: 'up', label: '↑', baseKey: 'Up', defaultAriaLabel: 'Arrow Up' },
  { id: 'right', label: '→', baseKey: 'Right', defaultAriaLabel: 'Arrow Right' },
  { id: 'keyboard', label: 'KB', action: 'keyboard', ariaLabelKey: 'shell.touchBar.keyboard', defaultAriaLabel: 'Toggle keyboard' },
];

const MINIMAL_ROW: readonly TouchBarKeySpec[] = [
  { id: 'esc', label: 'Esc', baseKey: 'Escape', defaultAriaLabel: 'Escape' },
  { id: 'tab', label: 'Tab', baseKey: 'Tab', defaultAriaLabel: 'Tab' },
  { id: 'ctrl-c', label: '^C', rawSequence: '\x03', defaultAriaLabel: 'Ctrl+C' },
  { id: 'copy', label: 'Copy', action: 'copy', ariaLabelKey: 'shell.touchBar.copy', defaultAriaLabel: 'Copy' },
  { id: 'paste', label: 'Paste', action: 'paste', ariaLabelKey: 'shell.touchBar.paste', defaultAriaLabel: 'Paste' },
  { id: 'enter', label: '↵', baseKey: 'Enter', colSpan: 2, defaultAriaLabel: 'Enter' },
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
    return window.innerWidth < 768 || isTouchCapableEnvironment();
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
      setIsTouchOrNarrowViewport(window.innerWidth < 768 || isTouchCapableEnvironment());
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
        className="shrink-0 select-none border-t border-border/70 bg-muted/40 px-2 pt-0.5 backdrop-blur-sm dark:bg-card/90"
        style={{
          paddingBottom: keyboardOpen
            ? '2px'
            : 'max(4px, env(safe-area-inset-bottom, 0px))',
        }}
      >
        <button
          type="button"
          data-testid="shell-touchbar-expand"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setCollapsed(false)}
          aria-label={t('shell.touchBar.expand', { defaultValue: 'Expand terminal shortcuts' })}
          className="mx-auto flex h-6 w-full max-w-xs items-center justify-center gap-1 rounded text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ChevronUp className="h-3 w-3" aria-hidden="true" />
          <span>{t('shell.touchBar.expandLabel', { defaultValue: 'Shortcuts' })}</span>
        </button>
      </div>
    );
  }

  const isSingleRowKeyboardBar = keyboardOpen && !minimal;
  const keyHeightClass = isSingleRowKeyboardBar ? 'h-8' : 'h-[34px]';

  const renderButton = (spec: TouchBarKeySpec) => {
    const isModifierActive =
      (spec.modifier === 'ctrl' && modifiers.ctrl) ||
      (spec.modifier === 'alt' && modifiers.alt);
    const isSecondaryToggleActive =
      (spec.action === 'keyboard' && keyboardOpen) ||
      (spec.action === 'more' && moreExpanded);
    const isToggleActive = isModifierActive || isSecondaryToggleActive;
    const requiresConnection =
      spec.action !== 'copy' &&
      spec.action !== 'keyboard' &&
      spec.action !== 'more' &&
      spec.action !== 'collapse';
    const isDisabled = requiresConnection && !isConnected;

    let colorClasses =
      'border-border/70 bg-background/95 text-foreground/90 shadow-[0_1px_0_rgba(0,0,0,0.03)] hover:bg-accent active:bg-accent/80 dark:border-border/80 dark:bg-muted/55 dark:hover:bg-muted';
    if (isModifierActive) {
      colorClasses = 'border-primary bg-primary text-primary-foreground shadow-sm';
    } else if (isSecondaryToggleActive) {
      colorClasses = 'border-border bg-accent text-foreground';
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
        className={`relative flex ${keyHeightClass} min-w-0 select-none items-center justify-center rounded border px-0.5 text-[11px] font-medium leading-normal transition-colors active:translate-y-px disabled:cursor-not-allowed disabled:opacity-40 ${colorClasses}`}
      >
        {spec.action === 'keyboard' ? (
          keyboardOpen ? (
            <span className="inline-flex items-center gap-0.5" aria-hidden="true">
              <Keyboard className="h-3.5 w-3.5" />
              <ChevronDown className="h-2.5 w-2.5 opacity-80" />
            </span>
          ) : (
            <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
          )
        ) : spec.action === 'more' ? (
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        ) : spec.action === 'collapse' ? (
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <span className="whitespace-nowrap leading-normal">{localizedLabel}</span>
        )}
        {isModifierActive && (
          <span
            aria-hidden="true"
            className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-primary-foreground"
          />
        )}
      </button>
    );
  };

  const rows = minimal
    ? [MINIMAL_ROW]
    : isSingleRowKeyboardBar
      ? [KEYBOARD_OPEN_ROW]
      : moreExpanded
        ? [PRIMARY_ROW_1, PRIMARY_ROW_2, EXTRA_ROW_3]
        : [PRIMARY_ROW_1, PRIMARY_ROW_2];

  const rowGridClass = isSingleRowKeyboardBar
    ? 'grid grid-cols-10 gap-[3px]'
    : 'grid grid-cols-8 gap-1';

  return (
    <div
      data-testid="shell-touchbar"
      data-keyboard-open={keyboardOpen || undefined}
      data-compact-mode={isSingleRowKeyboardBar ? 'keyboard-single-row' : 'standard'}
      className="shrink-0 select-none border-t border-border/70 bg-muted/40 px-1 pt-1 backdrop-blur-sm dark:bg-card/90"
      style={{
        paddingBottom: keyboardOpen
          ? '3px'
          : 'max(4px, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-1">
        {rows.map((rowSpecs, rowIdx) => (
          <div
            key={`touchbar-row-${rowIdx}`}
            data-testid={`shell-touchbar-row-${rowIdx}`}
            className={rowGridClass}
          >
            {rowSpecs.map(renderButton)}
          </div>
        ))}
      </div>
    </div>
  );
}
