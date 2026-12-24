import * as React from 'react';
import { createPortal } from 'react-dom';
import { Maximize2Icon, Minimize2Icon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { resizeComposerTextarea } from '@/shared/composerTextareaResize';
import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { cn } from '@/shared/utils';

type SelectionSnapshot = {
  start: number;
  end: number;
  direction?: 'forward' | 'backward' | 'none';
};

export type ExpandableTextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  /** Optional heading shown in the fullscreen editor header (e.g. the form field's label). */
  fullscreenTitle?: string;
};

/**
 * Drop-in replacement for a plain `<textarea>` in forms, currently used by the
 * scheduled-jobs form: the field auto-grows with its content and, once the text
 * spans more than two lines, offers a fullscreen editing layer portaled to
 * `document.body` so ancestor modal `backdrop-filter` / `overflow-hidden` rules
 * never clip the header or double-offset PWA safe areas.
 */
export const ExpandableTextarea = React.forwardRef<HTMLTextAreaElement, ExpandableTextareaProps>(
  ({ className, fullscreenTitle, onKeyDown, ...props }, ref) => {
    const { t } = useTranslation('chat');
    const innerRef = React.useRef<HTMLTextAreaElement | null>(null);
    const fullscreenShellRef = React.useRef<HTMLDivElement | null>(null);
    const lineHeightRef = React.useRef<number | null>(null);
    const selectionSnapshotRef = React.useRef<SelectionSnapshot | null>(null);
    const compactHeightRef = React.useRef<number>(0);
    // Whether the compact field's content spans more than two lines, which is
    // when the expand trigger appears (same rule as the chat composer).
    const [isExpanded, setIsExpanded] = React.useState(false);
    // Whether the editor is currently presented in the portaled full-viewport layer.
    const [isFullscreen, setIsFullscreen] = React.useState(false);

    const setRefs = React.useCallback((node: HTMLTextAreaElement | null) => {
      innerRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    }, [ref]);

    const autosize = React.useCallback(() => {
      const textarea = innerRef.current;
      if (!textarea) {
        return;
      }
      const result = resizeComposerTextarea(textarea, lineHeightRef.current);
      lineHeightRef.current = result.lineHeight;
      setIsExpanded((previous) => (previous === result.expanded ? previous : result.expanded));
    }, []);

    // Restore caret selection after portal mount/unmount and keep compact height
    // synced with controlled value edits.
    React.useLayoutEffect(() => {
      const textarea = innerRef.current;
      if (!textarea) {
        return;
      }
      if (isFullscreen) {
        textarea.style.height = '';
      } else {
        autosize();
      }
      const snapshot = selectionSnapshotRef.current;
      if (snapshot) {
        selectionSnapshotRef.current = null;
        textarea.focus();
        try {
          textarea.setSelectionRange(snapshot.start, snapshot.end, snapshot.direction);
        } catch {
          // Ignore selection restoration errors on detached/unsupported inputs.
        }
      }
    }, [isFullscreen, props.value, autosize]);

    const captureSelection = React.useCallback(() => {
      const textarea = innerRef.current;
      if (!textarea) {
        return;
      }
      selectionSnapshotRef.current = {
        start: textarea.selectionStart ?? textarea.value.length,
        end: textarea.selectionEnd ?? textarea.value.length,
        direction: textarea.selectionDirection ?? undefined,
      };
    }, []);

    const enterFullscreen = React.useCallback(() => {
      if (innerRef.current) {
        compactHeightRef.current = innerRef.current.offsetHeight;
      }
      captureSelection();
      setIsFullscreen(true);
    }, [captureSelection]);

    const exitFullscreen = React.useCallback(() => {
      captureSelection();
      setIsFullscreen(false);
    }, [captureSelection]);

    useTopEscapeLayer(fullscreenShellRef, isFullscreen, exitFullscreen);

    const headerTitle = fullscreenTitle ?? t('input.fullscreenTitle', { defaultValue: 'Fullscreen editor' });
    const expandLabel = t('input.expandEditor', { defaultValue: 'Fullscreen editor' });
    const collapseLabel = t('input.collapseEditor', { defaultValue: 'Exit fullscreen' });
    const showExpandTrigger = isExpanded && !isFullscreen;

    const textareaElement = (
      <textarea
        {...props}
        ref={setRefs}
        data-fullscreen-editor={isFullscreen ? 'true' : undefined}
        onInput={(event) => {
          autosize();
          props.onInput?.(event);
        }}
        onKeyDown={onKeyDown}
        className={
          isFullscreen
            ? 'block min-h-0 w-full flex-1 resize-none overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 text-sm leading-6 text-foreground placeholder:text-muted-foreground/50 focus:outline-none sm:px-6'
            : cn(
                'block max-h-[40vh] w-full resize-none overflow-y-auto overscroll-contain rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground transition-colors placeholder:text-muted-foreground/50 focus:border-primary/40 focus:outline-none focus:ring-1 focus:ring-primary/15 sm:max-h-[300px]',
                showExpandTrigger && 'pr-9',
              )
        }
      />
    );

    if (!isFullscreen) {
      return (
        <div className={cn('relative', className)}>
          {textareaElement}
          {showExpandTrigger && (
            <div className="absolute right-2 top-2 z-10">
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={enterFullscreen}
                aria-label={expandLabel}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-card/90 text-muted-foreground shadow-sm ring-1 ring-border/40 backdrop-blur-sm hover:bg-accent hover:text-foreground"
              >
                <Maximize2Icon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      );
    }

    const fullscreenShell = (
      <div
        ref={fullscreenShellRef}
        role="dialog"
        aria-modal="true"
        aria-label={headerTitle}
        data-fullscreen-shell="true"
        data-escape-layer="true"
        className="workspace-viewport-fixed fixed inset-0 z-[60] flex flex-col bg-background"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-2 sm:px-4">
          <span className="truncate text-xs font-medium text-muted-foreground">
            {headerTitle}
          </span>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={exitFullscreen}
            aria-label={collapseLabel}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border/60 bg-card/80 px-2.5 text-xs font-medium text-foreground shadow-sm hover:bg-accent"
          >
            <Minimize2Icon className="h-3.5 w-3.5 text-muted-foreground" />
            <span>{collapseLabel}</span>
          </button>
        </div>

        <div className="relative mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col">
          {textareaElement}
        </div>
      </div>
    );

    return (
      <>
        <div
          aria-hidden="true"
          className={cn('relative', className)}
          style={compactHeightRef.current > 0 ? { minHeight: `${compactHeightRef.current}px` } : undefined}
        />
        {typeof document !== 'undefined' ? createPortal(fullscreenShell, document.body) : fullscreenShell}
      </>
    );
  }
);
ExpandableTextarea.displayName = 'ExpandableTextarea';
