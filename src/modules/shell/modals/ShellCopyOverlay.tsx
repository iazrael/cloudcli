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
import { Check, Copy, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ShellCopyBufferSnapshot } from '@/shared/types';
import { copyTextToClipboard } from '@/shared/utils';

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
  // Drives brief visual confirmation feedback after an explicit Copy button press.
  const [copiedFeedback, setCopiedFeedback] = useState(false);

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
    if (ok) {
      setCopiedFeedback(true);
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
      feedbackTimerRef.current = setTimeout(() => {
        feedbackTimerRef.current = null;
        setCopiedFeedback(false);
      }, 1200);
    }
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
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/60 px-3 py-2">
        <span className="text-xs font-semibold text-foreground">
          {t('shell.copyOverlay.lineSummary', {
            loaded: loadedLines,
            total: snapshot.totalLines,
            defaultValue: 'Select & Copy ({{loaded}}/{{total}} lines)',
          })}
        </span>

        <div className="ml-auto flex items-center gap-2">
          <button
            ref={primaryButtonRef}
            type="button"
            data-testid="shell-copy-confirm"
            onClick={() => {
              void handleCopy();
            }}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-blue-500 active:bg-blue-700"
          >
            {copiedFeedback ? (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {copiedFeedback
                ? t('shell.copyOverlay.copied', { defaultValue: 'Copied' })
                : hasSelection
                  ? t('shell.copyOverlay.copySelection', { defaultValue: 'Copy Selection' })
                  : t('shell.copyOverlay.copyAll', { defaultValue: 'Copy All' })}
            </span>
          </button>

          <button
            type="button"
            data-testid="shell-copy-close"
            onClick={onClose}
            className="inline-flex min-h-[40px] items-center gap-1 rounded-md border border-border bg-background px-3 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('shell.copyOverlay.done', { defaultValue: 'Done' })}</span>
          </button>
        </div>
      </div>

      <div
        ref={contentRef}
        tabIndex={0}
        data-testid="shell-copy-content"
        className="min-h-0 flex-1 overflow-auto overscroll-contain p-3"
      >
        {linesAbove > 0 && (
          <button
            type="button"
            onClick={handleLoadMore}
            className="mb-3 block min-h-[40px] w-full rounded-md border border-border bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('shell.copyOverlay.loadMore', {
              count: linesAbove,
              defaultValue: '▲ Load earlier lines ({{count}} above)',
            })}
          </button>
        )}

        <pre className="m-0 select-text whitespace-pre font-mono text-xs leading-relaxed text-foreground">
          {snapshot.text}
        </pre>
      </div>
    </div>
  );
}
