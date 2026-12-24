import * as React from 'react';
import { Maximize2Icon, Minimize2Icon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { resizeComposerTextarea } from '@/shared/composerTextareaResize';
import { cn } from '@/shared/utils';

export type ExpandableTextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

/**
 * Drop-in replacement for a plain `<textarea>` in forms, currently used by the
 * scheduled-jobs form: the field auto-grows with its content and, once the text
 * spans more than two lines, offers the chat composer's fullscreen editing
 * layer (in-place fixed overlay, Esc or the header button to leave). `className`
 * styles the compact wrapper; the fullscreen shell owns its own layout.
 */
export const ExpandableTextarea = React.forwardRef<HTMLTextAreaElement, ExpandableTextareaProps>(
  ({ className, onKeyDown, ...props }, ref) => {
    const { t } = useTranslation('chat');
    const innerRef = React.useRef<HTMLTextAreaElement | null>(null);
    const lineHeightRef = React.useRef<number | null>(null);
    // Whether the compact field's content spans more than two lines, which is
    // when the expand trigger appears (same rule as the chat composer).
    const [isExpanded, setIsExpanded] = React.useState(false);
    // Fullscreen swaps the field into a full-viewport editing layer without
    // remounting the textarea, so caret/selection/IME state survive the switch.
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

    // Height handoff between the fullscreen flex layout and compact auto-resize:
    // entering fullscreen drops the inline height override, leaving re-measures so
    // the compact field reflects edits made while fullscreen.
    React.useLayoutEffect(() => {
      const textarea = innerRef.current;
      if (!textarea) {
        return;
      }
      if (isFullscreen) {
        textarea.style.height = '';
        return;
      }
      autosize();
    }, [isFullscreen, props.value, autosize]);

    React.useEffect(() => {
      if (!isFullscreen) {
        return;
      }
      // Esc leaves fullscreen at capture time, but never steals it from open
      // menus or modals rendered above the editor.
      const handleEscape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
          return;
        }
        if (document.querySelector('[role="menu"], [aria-modal="true"]') !== null) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setIsFullscreen(false);
      };
      window.addEventListener('keydown', handleEscape, { capture: true });
      return () => window.removeEventListener('keydown', handleEscape, { capture: true });
    }, [isFullscreen]);

    const enterFullscreen = React.useCallback(() => {
      setIsFullscreen(true);
      requestAnimationFrame(() => innerRef.current?.focus());
    }, []);

    const exitFullscreen = React.useCallback(() => {
      setIsFullscreen(false);
      requestAnimationFrame(() => innerRef.current?.focus());
    }, []);

    const showExpandTrigger = isExpanded && !isFullscreen;

    return (
      <div
        data-fullscreen-shell={isFullscreen ? 'true' : undefined}
        className={
          isFullscreen
            ? 'workspace-viewport-fixed fixed inset-0 z-[60] flex flex-col bg-background'
            : cn('relative', className)
        }
      >
        {isFullscreen && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-2 sm:px-4">
            <span className="text-xs font-medium text-muted-foreground">
              {t('input.fullscreenTitle', { defaultValue: 'Fullscreen editor' })}
            </span>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={exitFullscreen}
              aria-label={t('input.collapseEditor', { defaultValue: 'Exit fullscreen' })}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Minimize2Icon className="h-4 w-4" />
            </button>
          </div>
        )}

        <div
          className={
            isFullscreen
              ? 'relative mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col'
              : 'relative'
          }
        >
          {showExpandTrigger && (
            <div className="absolute right-2 top-2 z-10">
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={enterFullscreen}
                aria-label={t('input.expandEditor', { defaultValue: 'Fullscreen editor' })}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-card/90 text-muted-foreground shadow-sm ring-1 ring-border/40 backdrop-blur-sm hover:bg-accent hover:text-foreground"
              >
                <Maximize2Icon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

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
                ? 'block min-h-0 w-full flex-1 resize-none overflow-y-auto px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 text-sm leading-6 text-foreground placeholder:text-muted-foreground/50 focus:outline-none sm:px-6'
                : cn(
                    'block max-h-[40vh] w-full resize-none overflow-y-auto rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm text-foreground transition-colors placeholder:text-muted-foreground/50 focus:border-primary/40 focus:outline-none focus:ring-1 focus:ring-primary/15 sm:max-h-[300px]',
                    showExpandTrigger && 'pr-9',
                  )
            }
          />
        </div>
      </div>
    );
  }
);
ExpandableTextarea.displayName = 'ExpandableTextarea';
