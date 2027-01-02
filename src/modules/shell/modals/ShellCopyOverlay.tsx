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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Link2,
  LogOut,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  formatTerminalLinkHost,
  formatTerminalLinkPath,
  splitTextWithHttpUrls,
} from '@/modules/shell/utils/shellTerminalLinks';
import type { ShellCopyBufferSnapshot } from '@/shared/types';
import { cn, copyTextToClipboard } from '@/shared/utils';

const DEFAULT_VISIBLE_LINKS = 2;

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
  const linkFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Tracks whether the user currently has an active native DOM text selection inside the buffer preview.
  const [hasSelection, setHasSelection] = useState(false);
  // Drives brief confirmation or failure feedback after an explicit Copy button press.
  const [copyFeedback, setCopyFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  // Expands the detected-links drawer when more than two links appear in the loaded terminal slice.
  const [linksExpanded, setLinksExpanded] = useState(false);
  // Tracks transient copy feedback for an individual detected link row without affecting main text copy state.
  const [copiedLinkState, setCopiedLinkState] = useState<{
    url: string;
    status: 'copied' | 'failed';
  } | null>(null);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
      if (linkFeedbackTimerRef.current !== null) {
        clearTimeout(linkFeedbackTimerRef.current);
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

  const handleCopyLink = useCallback(async (url: string) => {
    const ok = await copyTextToClipboard(url);
    setCopiedLinkState({ url, status: ok ? 'copied' : 'failed' });
    if (linkFeedbackTimerRef.current !== null) {
      clearTimeout(linkFeedbackTimerRef.current);
    }
    linkFeedbackTimerRef.current = setTimeout(
      () => {
        linkFeedbackTimerRef.current = null;
        setCopiedLinkState(null);
      },
      ok ? 1200 : 2000,
    );
  }, []);

  const textSegments = useMemo(() => splitTextWithHttpUrls(snapshot.text), [snapshot.text]);

  const detectedLinks = useMemo(() => {
    if (snapshot.links !== undefined) {
      return snapshot.links;
    }
    const seen = new Set<string>();
    const urls: string[] = [];
    for (let i = textSegments.length - 1; i >= 0; i -= 1) {
      const seg = textSegments[i]!;
      if (seg.kind === 'link' && !seen.has(seg.href)) {
        seen.add(seg.href);
        urls.push(seg.href);
      }
    }
    return urls;
  }, [snapshot.links, textSegments]);

  const visibleLinks = linksExpanded ? detectedLinks : detectedLinks.slice(0, DEFAULT_VISIBLE_LINKS);
  const hiddenLinksCount = Math.max(0, detectedLinks.length - DEFAULT_VISIBLE_LINKS);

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

      {detectedLinks.length > 0 && (
        <div
          data-testid="shell-copy-links"
          className="border-b border-border/60 bg-muted/20 px-2.5 py-1.5 sm:px-3.5"
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <Link2 className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
              <span>
                {t('shell.copyOverlay.linksHeading', {
                  count: detectedLinks.length,
                  defaultValue: 'Links ({{count}})',
                })}
              </span>
            </div>
            {hiddenLinksCount > 0 && (
              <button
                type="button"
                data-testid="shell-copy-links-toggle"
                onClick={() => setLinksExpanded((expanded) => !expanded)}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {linksExpanded ? (
                  <>
                    <ChevronUp className="h-3 w-3" aria-hidden="true" />
                    <span>{t('shell.copyOverlay.showLessLinks', { defaultValue: 'Show less' })}</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3 w-3" aria-hidden="true" />
                    <span>
                      {t('shell.copyOverlay.showMoreLinks', {
                        count: hiddenLinksCount,
                        defaultValue: '+{{count}} more',
                      })}
                    </span>
                  </>
                )}
              </button>
            )}
          </div>

          <ul className="max-h-40 space-y-1 overflow-y-auto">
            {visibleLinks.map((url) => {
              const linkStatus = copiedLinkState?.url === url ? copiedLinkState.status : 'idle';
              const host = formatTerminalLinkHost(url);
              const pathSuffix = formatTerminalLinkPath(url);
              return (
                <li
                  key={url}
                  data-testid="shell-copy-link-item"
                  className="flex items-center gap-1.5 rounded border border-border/60 bg-card px-2 py-1"
                >
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="shell-copy-link-open"
                    title={url}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="shrink-0 font-semibold">{host}</span>
                    {pathSuffix && (
                      <span className="truncate font-mono text-muted-foreground">{pathSuffix}</span>
                    )}
                  </a>
                  <button
                    type="button"
                    data-testid="shell-copy-link-copy"
                    data-copy-state={linkStatus}
                    aria-label={t('shell.copyOverlay.copyLink', { defaultValue: 'Copy link' })}
                    onClick={() => {
                      void handleCopyLink(url);
                    }}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      linkStatus === 'copied'
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : linkStatus === 'failed'
                          ? 'border-destructive/40 bg-destructive/10 text-destructive'
                          : 'border-border/70 bg-background/80 text-foreground/85 hover:bg-accent',
                    )}
                  >
                    {linkStatus === 'copied' ? (
                      <Check className="h-3 w-3" aria-hidden="true" />
                    ) : linkStatus === 'failed' ? (
                      <AlertCircle className="h-3 w-3" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden="true" />
                    )}
                    <span>
                      {linkStatus === 'copied'
                        ? t('shell.copyOverlay.copied', { defaultValue: 'Copied' })
                        : linkStatus === 'failed'
                          ? t('shell.copyOverlay.copyFailed', { defaultValue: 'Copy Failed' })
                          : t('shell.copyOverlay.copyLink', { defaultValue: 'Copy' })}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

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
          {textSegments.map((segment, idx) =>
            segment.kind === 'link' ? (
              <a
                key={`${idx}-${segment.href}`}
                href={segment.href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
              >
                {segment.value}
              </a>
            ) : (
              segment.value
            ),
          )}
        </pre>
      </div>
    </div>
  );
}
