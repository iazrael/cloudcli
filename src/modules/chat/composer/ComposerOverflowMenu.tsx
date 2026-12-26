import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { EraserIcon, PaperclipIcon, PlusIcon, SquareSlashIcon, XIcon } from 'lucide-react';

import { ComposerMenuItem } from '@/shared/ui/ComposerMenuPrimitives';
import { PromptInputButton } from '@/modules/chat/composer/PromptInputFork';

type ComposerOverflowMenuProps = {
  onOpenAttachmentPicker: () => void;
  slashCommandsCount: number;
  onToggleCommandMenu: () => void;
  /** Absent when the provider offers no context clearing: the row drops out entirely. */
  onClearContext?: () => void;
  /** A running turn is still writing to the context being cleared. */
  isTurnRunning: boolean;
  onClearInput?: () => void;
  clearInputDisabled?: boolean;
};

const PANEL_PREFERRED_WIDTH = 340;
const VIEWPORT_MARGIN = 8;
const MENU_GAP = 8;

type PanelAnchor = {
  left: number;
  bottom: number;
  maxHeight: number;
  width: number;
};

/**
 * Rendered by chat's ChatComposer as the mobile composer's "＋" entry: the
 * low-frequency tools — attachments, slash commands, clear-context — collect
 * behind it so the main row only carries high-frequency controls. The usage
 * button stays out on purpose (the user reads it constantly). Clear-input
 * is available here on the compact mobile composer. Anchored above its trigger growing rightward (the
 * mirror image of the desktop menus, which grow leftward from the send side).
 */
export function ComposerOverflowMenu({
  onOpenAttachmentPicker,
  slashCommandsCount,
  onToggleCommandMenu,
  onClearContext,
  isTurnRunning,
  onClearInput,
  clearInputDisabled,
}: ComposerOverflowMenuProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const [anchor, setAnchor] = useState<PanelAnchor | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback(() => {
    setIsOpen(false);
  }, []);

  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    setAnchor({
      left: Math.max(VIEWPORT_MARGIN, rect.left),
      bottom: window.innerHeight - rect.top + MENU_GAP,
      maxHeight: Math.max(160, rect.top - MENU_GAP - VIEWPORT_MARGIN),
      width: Math.min(PANEL_PREFERRED_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2),
    });
  }, []);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        close();
      }
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    updateAnchor();

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [isOpen, close, updateAnchor]);

  return (
    <>
      <PromptInputButton
        ref={triggerRef}
        tooltip={{ content: t('input.moreTools') }}
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        aria-label={t('input.moreTools')}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        // Lucide's Plus has a 14×14 glyph inside its 24×24 viewBox (vs 18–20 for
        // most icons); scale to 18px while keeping the same 4/3px physical stroke
        // as standard 16px Lucide icons.
        className="relative [&_svg]:size-[18px]"
      >
        <PlusIcon size={18} strokeWidth={4 / 3} absoluteStrokeWidth />
      </PromptInputButton>

      {isOpen && anchor && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('input.moreTools')}
          className="fixed z-[100] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-xl"
          style={{
            left: anchor.left,
            bottom: anchor.bottom,
            maxHeight: anchor.maxHeight,
            width: anchor.width,
          }}
        >
          <ComposerMenuItem
            role="menuitem"
            icon={<PaperclipIcon className="h-4 w-4" />}
            label={t('input.attachFiles')}
            isSelected={false}
            onSelect={() => {
              close();
              onOpenAttachmentPicker();
            }}
          />

          <ComposerMenuItem
            role="menuitem"
            icon={<SquareSlashIcon className="h-4 w-4" />}
            label={t('input.showAllCommands')}
            isSelected={false}
            trailing={
              slashCommandsCount > 0 ? (
                <span className="rounded-full bg-primary px-1.5 text-[10px] font-bold text-primary-foreground">
                  {slashCommandsCount}
                </span>
              ) : undefined
            }
            onSelect={() => {
              close();
              onToggleCommandMenu();
            }}
          />

          {onClearInput && (
            <ComposerMenuItem role="menuitem" icon={<XIcon className="h-4 w-4" />}
              label={t('input.clearInput', {defaultValue:'Clear input'})} isSelected={false}
              disabled={clearInputDisabled} onSelect={() => { close(); onClearInput(); }} />
          )}
          {onClearContext && (
            <ComposerMenuItem
              role="menuitem"
              icon={<EraserIcon className="h-4 w-4" />}
              label={t('misc.clearContext')}
              isSelected={false}
              disabled={isTurnRunning}
              onSelect={() => {
                close();
                onClearContext();
              }}
            />
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

export default ComposerOverflowMenu;
