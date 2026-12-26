/*
 * Adapted from TermBeam v1.25.5 (commit efd979abcebe20991686219940e6f1f9917f2726)
 * Source: src/frontend/src/components/Overlays/PasteOverlay.tsx
 *
 * Local security adaptations for CloudCLI:
 *   - Added explicit preview & confirmation for multiline or control-character clipboard payloads.
 *   - Rejects implicit image uploads and binds confirmation to the originating PTY target snapshot.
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

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ClipboardPaste } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { buildPastePreviewSummary } from '@/modules/shell/utils/shellKeyEncoding';
import type { ShellPendingPasteState } from '@/shared/types';

type ShellPasteModalProps = {
  pendingPaste: ShellPendingPasteState;
  onConfirm: () => void;
  onSubmitManual: (text: string) => void;
  onCancel: () => void;
};

/** Rendered by Shell when clipboard paste requires multiline/control-character inspection or native paste fallback. */
export default function ShellPasteModal({
  pendingPaste,
  onConfirm,
  onSubmitManual,
  onCancel,
}: ShellPasteModalProps) {
  const { t } = useTranslation('chat');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  // Holds user-entered or natively pasted text when browser clipboard read permission is denied or unavailable.
  const [manualText, setManualText] = useState('');

  const previewSummary = useMemo(() => {
    if (pendingPaste.kind === 'confirm') {
      return buildPastePreviewSummary(pendingPaste.text);
    }
    return manualText ? buildPastePreviewSummary(manualText) : null;
  }, [manualText, pendingPaste]);

  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => {
      if (pendingPaste.kind === 'manual') {
        textareaRef.current?.focus({ preventScroll: true });
      } else {
        confirmBtnRef.current?.focus({ preventScroll: true });
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [pendingPaste.kind]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const manualHint =
    pendingPaste.kind === 'manual'
      ? pendingPaste.reason === 'image-rejected'
        ? t('shell.pasteModal.imageRejected', {
            defaultValue:
              'Image paste and implicit uploads are disabled. Paste plain text below to send it to the terminal.',
          })
        : pendingPaste.reason === 'empty-clipboard'
          ? t('shell.pasteModal.emptyClipboard', {
              defaultValue: 'Clipboard is empty. Paste or type plain text below.',
            })
          : t('shell.pasteModal.permissionDenied', {
              defaultValue:
                'Clipboard read permission was denied or unavailable. Use your system paste inside the box below.',
            })
      : '';

  return (
    <div
      data-testid="shell-paste-modal"
      className="fixed inset-0 z-[10000] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('shell.pasteModal.title', { defaultValue: 'Confirm Terminal Paste' })}
        className="flex max-h-[85dvh] w-full max-w-lg flex-col gap-3 rounded-t-2xl border border-border bg-card p-4 text-foreground shadow-2xl sm:rounded-xl sm:p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          <ClipboardPaste className="h-4 w-4 shrink-0 text-blue-500" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-foreground">
            {pendingPaste.kind === 'confirm'
              ? t('shell.pasteModal.confirmTitle', {
                  count: previewSummary?.lineCount ?? 1,
                  defaultValue: 'Review Paste ({{count}} lines)',
                })
              : t('shell.pasteModal.manualTitle', {
                  defaultValue: 'Paste Plain Text',
                })}
          </h3>
        </div>

        {previewSummary?.hasNonNewlineControls && (
          <div
            data-testid="shell-paste-control-warning"
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {t('shell.pasteModal.controlCharsWarning', {
                tokens: previewSummary.controlTokens.join(', '),
                defaultValue:
                  'Contains control sequences ({{tokens}}). Verify before sending to the shell.',
              })}
            </span>
          </div>
        )}

        {pendingPaste.kind === 'confirm' ? (
          <>
            <div className="max-h-56 overflow-auto rounded-md border border-border bg-muted/60 p-3">
              <pre
                data-testid="shell-paste-preview"
                className="m-0 whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-foreground"
              >
                {previewSummary?.previewText}
              </pre>
            </div>
            {!pendingPaste.bracketedPasteMode && (previewSummary?.lineCount ?? 1) > 1 ? (
              <p
                data-testid="shell-paste-unbracketed-warning"
                className="text-xs font-medium text-amber-700 dark:text-amber-300"
              >
                {t('shell.pasteModal.unbracketedWarning', {
                  defaultValue:
                    'Bracketed paste is inactive in the running program — line breaks may execute commands immediately.',
                })}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t('shell.pasteModal.bracketedNote', {
                  defaultValue:
                    'Text is sent without appending an extra Enter key (bracketed paste preserved when supported).',
                })}
              </p>
            )}
          </>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">{manualHint}</p>
            <textarea
              ref={textareaRef}
              data-testid="shell-paste-manual-input"
              value={manualText}
              onChange={(event) => setManualText(event.target.value)}
              rows={4}
              placeholder={t('shell.pasteModal.placeholder', {
                defaultValue: 'Paste plain text here…',
              })}
              className="min-h-[112px] w-full resize-none rounded-md border border-border bg-background p-3 font-mono text-base text-foreground focus:border-blue-500 focus:outline-none"
            />
            {previewSummary &&
              (previewSummary.lineCount > 1 || previewSummary.hasNonNewlineControls) && (
                <div className="max-h-36 overflow-auto rounded-md border border-border bg-muted/60 p-2.5">
                  <pre
                    data-testid="shell-paste-preview"
                    className="m-0 whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-foreground"
                  >
                    {previewSummary.previewText}
                  </pre>
                </div>
              )}
            {!pendingPaste.bracketedPasteMode && (previewSummary?.lineCount ?? 0) > 1 && (
              <p
                data-testid="shell-paste-unbracketed-warning"
                className="text-xs font-medium text-amber-700 dark:text-amber-300"
              >
                {t('shell.pasteModal.unbracketedWarning', {
                  defaultValue:
                    'Bracketed paste is inactive in the running program — line breaks may execute commands immediately.',
                })}
              </p>
            )}
          </>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="shell-paste-cancel"
            onClick={onCancel}
            className="min-h-[44px] flex-1 rounded-md border border-border bg-background px-4 text-xs font-semibold text-foreground transition-colors hover:bg-muted sm:flex-none"
          >
            {t('shell.pasteModal.cancel', { defaultValue: 'Cancel' })}
          </button>

          {pendingPaste.kind === 'confirm' ? (
            <button
              ref={confirmBtnRef}
              type="button"
              data-testid="shell-paste-confirm"
              onClick={onConfirm}
              className="min-h-[44px] flex-1 rounded-md bg-blue-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-blue-500 active:bg-blue-700 sm:flex-none"
            >
              {t('shell.pasteModal.confirmAction', { defaultValue: 'Paste to Terminal' })}
            </button>
          ) : (
            <button
              type="button"
              data-testid="shell-paste-manual-submit"
              disabled={manualText.length === 0}
              onClick={() => onSubmitManual(manualText)}
              className="min-h-[44px] flex-1 rounded-md bg-blue-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-blue-500 active:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40 sm:flex-none"
            >
              {t('shell.pasteModal.confirmAction', { defaultValue: 'Paste to Terminal' })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
