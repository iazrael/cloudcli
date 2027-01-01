/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Source: src/frontend/src/components/Overlays/CopyOverlay.tsx
 *
 * Local adaptations for CloudCLI:
 *   - Integrated with CloudCLI's `copyTextToClipboard` helper and semantic Tailwind theme tokens.
 *   - Uses explicit user action to write to clipboard (no implicit selection-to-clipboard).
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
import { AlertCircle, Check, ChevronUp, Copy, LogOut } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ShellCopyBufferSnapshot } from '@/shared/types';
import { cn, copyTextToClipboard } from '@/shared/utils';

type ShellCopyOverlayProps = {
  snapshot: ShellCopyBufferSnapshot;
  onLoadMore: () => void;
  onClose: () => void;
};

/** Rendered by Shell when the user taps Copy (without an active xterm selection) or long-presses on mobile to select and copy terminal output natively. */
export default function ShellCopyOverlay({
  snapshot,
  onLoadMore,
  onClose,
}: ShellCopyOverlayProps) {
  const { t } = useTranslation('chat');
  const contentRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const savedSelectionRef = useRef('');
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Tracks whether the user currently has an active native DOM text selection inside the buffer preview.
  const [hasSelection, setHasSelection] = useState(false);
  // Drives brief confirmation or failure feedback after an explicit Copy button press.
  const [copyFeedback, setCopyFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => {
      const el = contentRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      primaryButtonRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const readSelectionInsideOverlay = useCallback((): string => {
    const selection = window.getSelection();
    const overlay = overlayRef.current;
    if (!selection || !overlay || selection.anchorNode === null) {
      return '';
    }
    const anchorInside = overlay.contains(selection.anchorNode);
    const focusInside =
      selection.focusNode === null || overlay.contains(selection.focusNode);
    return anchorInside && focusInside ? selection.toString() : '';
  }, []);

  useEffect(() => {
    const onSelectionChange = () => {
      const selectedText = readSelectionInsideOverlay();
      if (selectedText.length > 0) {
        savedSelectionRef.current = selectedText;
        setHasSelection(true);
      } else {
        savedSelectionRef.current = '';
        setHasSelection(false);
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [readSelectionInsideOverlay]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleLoadMore = useCallback(() => {
    const el = contentRef.current;
    const previousHeight = el?.scrollHeight ?? 0;
    onLoadMore();
    window.requestAnimationFrame(() => {
      if (el) {
        el.scrollTop += el.scrollHeight - previousHeight;
      }
    });
  }, [onLoadMore]);

  const handleCopy = useCallback(async () => {
    const liveSelection = readSelectionInsideOverlay();
    const targetText = liveSelection || savedSelectionRef.current || snapshot.text;
    if (!targetText) {
      return;
    }
    const ok = await copyTextToClipboard(targetText);
    setCopyFeedback(ok ? 'copied' : 'failed');
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(
      () => {
        feedbackTimerRef.current = null;
        setCopyFeedback('idle');
      },
      ok ? 1200 : 2000,
    );
  }, [readSelectionInsideOverlay, snapshot.text]);

  const loadedLines = snapshot.totalLines - snapshot.loadedFrom;
  const linesAbove = snapshot.loadedFrom;

  return (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={t('shell.copyOverlay.title', { defaultValue: 'Copy Terminal Output' })}
      data-testid="shell-copy-overlay"
      className="absolute inset-0 z-40 flex flex-col bg-card text-foreground"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1 sm:px-3.5 sm:py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {hasSelection && (
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
            />
          )}
          <span
            className={cn(
              'truncate font-mono text-[11px] font-medium tabular-nums',
              hasSelection ? 'text-foreground' : 'text-muted-foreground',
            )}
          >
            {t('shell.copyOverlay.lineSummary', {
              loaded: loadedLines,
              total: snapshot.totalLines,
              defaultValue: '{{loaded}}/{{total}} lines',
            })}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            ref={primaryButtonRef}
            type="button"
            data-testid="shell-copy-confirm"
            data-copy-state={copyFeedback}
            data-has-selection={hasSelection || undefined}
            onClick={() => {
              void handleCopy();
            }}
            className={cn(
              "relative inline-flex h-7 flex-shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-[11px] font-medium leading-normal transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              copyFeedback === 'copied'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : copyFeedback === 'failed'
                  ? 'border-destructive/40 bg-destructive/10 text-destructive'
                  : hasSelection
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm hover:bg-primary/90 active:bg-primary/80'
                    : 'border-primary/30 bg-primary/[0.06] text-primary hover:bg-primary/[0.12]',
            )}
          >
            {copyFeedback === 'copied' ? (
              <Check className="h-3 w-3" aria-hidden="true" />
            ) : copyFeedback === 'failed' ? (
              <AlertCircle className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Copy className="h-3 w-3" aria-hidden="true" />
            )}
            <span>
              {copyFeedback === 'copied'
                ? t('shell.copyOverlay.copied', { defaultValue: 'Copied' })
                : copyFeedback === 'failed'
                  ? t('shell.copyOverlay.copyFailed', { defaultValue: 'Copy Failed' })
                  : hasSelection
                    ? t('shell.copyOverlay.copySelection', { defaultValue: 'Copy Selected' })
                    : t('shell.copyOverlay.copyAll', { defaultValue: 'Copy All' })}
            </span>
          </button>

          <button
            type="button"
            data-testid="shell-copy-close"
            onClick={onClose}
            className="relative inline-flex h-7 flex-shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border/80 bg-card px-2 text-[11px] font-medium leading-normal text-foreground/80 transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-secondary/70"
          >
            <LogOut className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            <span>{t('shell.copyOverlay.done', { defaultValue: 'Exit' })}</span>
          </button>
        </div>
      </div>

      <div
        ref={contentRef}
        tabIndex={0}
        data-testid="shell-copy-content"
        className="min-h-0 flex-1 overflow-auto overscroll-contain px-2.5 pb-10 pt-2 sm:px-3.5"
      >
        {linesAbove > 0 && (
          <button
            type="button"
            onClick={handleLoadMore}
            className="mb-2 flex h-7 w-full items-center justify-center gap-1 rounded border border-border/60 bg-muted/30 px-2.5 text-[11px] font-medium leading-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>
              {t('shell.copyOverlay.loadMore', {
                count: linesAbove,
                defaultValue: 'Load earlier lines ({{count}} above)',
              })}
            </span>
          </button>
        )}

        <pre className="m-0 select-text whitespace-pre font-mono text-xs leading-relaxed text-foreground">
          {snapshot.text}
        </pre>
      </div>
    </div>
  );
}
