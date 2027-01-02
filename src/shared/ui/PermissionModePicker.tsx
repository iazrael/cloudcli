import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  ChevronDown,
  Eye,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Zap,
  type LucideIcon,
} from 'lucide-react';

import { useComposerMenuAnchor } from '@/shared/hooks/useComposerMenuAnchor';
import type { PermissionMode } from '@/shared/types';
import {
  ComposerMenuHeading,
  ComposerMenuItem,
  ComposerMenuSurface,
} from '@/shared/ui/ComposerMenuPrimitives';
import { cn } from '@/shared/utils';

type PermissionModeAppearance = {
  icon: LucideIcon;
  /** English fallback label when no translation exists for the mode. */
  fallbackLabel: string;
  /** Compact composer trigger button styling. */
  composerTrigger: string;
  /** Form/settings card trigger icon badge styling. */
  iconBadge: string;
  /** Form/settings card trigger border/tint styling. */
  cardTrigger: string;
  /** Menu item foreground tint. */
  item: string;
};

const MODE_APPEARANCE: Record<PermissionMode, PermissionModeAppearance> = {
  plan: {
    icon: Eye,
    fallbackLabel: 'Plan Mode',
    composerTrigger: 'border-slate-300/70 bg-slate-500/8 text-slate-700 hover:bg-slate-500/15 dark:border-slate-600/50 dark:bg-slate-500/15 dark:text-slate-200 dark:hover:bg-slate-500/25',
    iconBadge: 'border-slate-300/60 bg-slate-500/10 text-slate-600 dark:border-slate-600/50 dark:bg-slate-500/15 dark:text-slate-300',
    cardTrigger: 'border-slate-300/70 bg-slate-500/[0.03] hover:bg-slate-500/[0.06] dark:border-slate-600/50 dark:bg-slate-500/[0.08]',
    item: 'text-slate-700 dark:text-slate-200',
  },
  default: {
    icon: ShieldCheck,
    fallbackLabel: 'Default',
    composerTrigger: 'border-sky-300/60 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-600/40 dark:bg-sky-900/20 dark:text-sky-300 dark:hover:bg-sky-900/30',
    iconBadge: 'border-sky-300/60 bg-sky-500/10 text-sky-600 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-400',
    cardTrigger: 'border-sky-300/60 bg-sky-500/[0.03] hover:bg-sky-500/[0.06] dark:border-sky-500/35 dark:bg-sky-500/[0.07]',
    item: 'text-sky-700 dark:text-sky-300',
  },
  acceptEdits: {
    icon: Zap,
    fallbackLabel: 'Accept Edits',
    composerTrigger: 'border-emerald-300/60 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-600/40 dark:bg-emerald-900/15 dark:text-emerald-300 dark:hover:bg-emerald-900/25',
    iconBadge: 'border-emerald-300/60 bg-emerald-500/10 text-emerald-600 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-400',
    cardTrigger: 'border-emerald-300/60 bg-emerald-500/[0.03] hover:bg-emerald-500/[0.06] dark:border-emerald-500/35 dark:bg-emerald-500/[0.07]',
    item: 'text-emerald-700 dark:text-emerald-300',
  },
  auto: {
    icon: Bot,
    fallbackLabel: 'Auto',
    composerTrigger: 'border-blue-300/60 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-600/40 dark:bg-blue-900/15 dark:text-blue-300 dark:hover:bg-blue-900/25',
    iconBadge: 'border-blue-300/60 bg-blue-500/10 text-blue-600 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-400',
    cardTrigger: 'border-blue-300/60 bg-blue-500/[0.03] hover:bg-blue-500/[0.06] dark:border-blue-500/35 dark:bg-blue-500/[0.07]',
    item: 'text-blue-700 dark:text-blue-300',
  },
  bypassPermissions: {
    icon: ShieldAlert,
    fallbackLabel: 'Bypass Permissions',
    composerTrigger: 'border-amber-400/70 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-600/50 dark:bg-amber-950/30 dark:text-amber-300 dark:hover:bg-amber-950/45',
    iconBadge: 'border-amber-400/70 bg-amber-500/12 text-amber-600 dark:border-amber-500/50 dark:bg-amber-500/15 dark:text-amber-400',
    cardTrigger: 'border-amber-400/70 bg-amber-500/[0.05] hover:bg-amber-500/[0.09] dark:border-amber-500/45 dark:bg-amber-500/[0.10]',
    item: 'text-amber-700 dark:text-amber-300',
  },
};

const UNKNOWN_MODE_APPEARANCE: PermissionModeAppearance = {
  icon: ShieldQuestion,
  fallbackLabel: '',
  composerTrigger: 'border-border/60 bg-muted/50 text-muted-foreground hover:bg-muted',
  iconBadge: 'border-border bg-muted text-muted-foreground',
  cardTrigger: 'border-input bg-background hover:bg-accent/40',
  item: 'text-foreground',
};

/**
 * Shared by `ComposerPermissionMenu` and `PermissionModePicker` so every permission
 * surface uses the exact same icon and safety color ramp for each mode.
 */
export function getPermissionModeAppearance(mode: PermissionMode | string): PermissionModeAppearance {
  if (mode === 'bot_default') return { ...MODE_APPEARANCE.auto, fallbackLabel: 'Follow Bot' };
  return MODE_APPEARANCE[mode as PermissionMode] ?? UNKNOWN_MODE_APPEARANCE;
}

type PermissionModePickerProps<T extends string = PermissionMode> = {
  value: T;
  modes: readonly T[];
  onChange: (nextMode: T) => void;
  ariaLabel: string;
  heading?: string;
  disabled?: boolean;
  /** Optional custom label resolver (falls back to `chat:codex.modes.<mode>`). */
  getLabel?: (mode: T) => string;
  /** Optional custom short description resolver (falls back to `chat:codex.descriptions.<mode>`). */
  getDescription?: (mode: T) => string | undefined;
  /** Compact height variant for dense inline forms such as ScheduledJobForm. */
  compact?: boolean;
  className?: string;
};

/**
 * Used by the bots, settings, and scheduled-jobs modules to show only the currently active
 * permission mode and reveal the full list on click, matching the chat composer menu language.
 */
export function PermissionModePicker<T extends string = PermissionMode>({
  value,
  modes,
  onChange,
  ariaLabel,
  heading,
  disabled = false,
  getLabel,
  getDescription,
  compact = false,
  className,
}: PermissionModePickerProps<T>) {
  const { t: tChat } = useTranslation('chat');
  // Controls whether the popover option list is open.
  const [isOpen, setIsOpen] = useState(false);
  // Tracks the trigger width so the popover stays at least as wide as its trigger card.
  const [triggerWidth, setTriggerWidth] = useState<number | undefined>(undefined);

  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close, 420);

  const resolveLabel = (mode: T): string => {
    if (getLabel) {
      return getLabel(mode);
    }
    const appearance = getPermissionModeAppearance(mode);
    return tChat(`codex.modes.${mode}`, { defaultValue: appearance.fallbackLabel || mode });
  };

  const resolveDescription = (mode: T): string | undefined => {
    if (getDescription) {
      return getDescription(mode);
    }
    const desc = tChat(`codex.descriptions.${mode}`, { defaultValue: '' });
    return desc || undefined;
  };

  const activeAppearance = getPermissionModeAppearance(value);
  const ActiveIcon = activeAppearance.icon;
  const activeLabel = resolveLabel(value);
  const activeDescription = resolveDescription(value);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        onClick={() => {
          const rect = triggerRef.current?.getBoundingClientRect();
          setTriggerWidth(rect?.width && rect.width > 0 ? Math.round(rect.width) : undefined);
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        className={cn(
          'flex w-full items-center gap-2.5 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
          compact ? 'h-9 px-2.5' : 'px-3 py-2.5',
          activeAppearance.cardTrigger,
          className,
        )}
      >
        <span
          className={cn(
            'flex shrink-0 items-center justify-center rounded-lg border',
            compact ? 'h-6 w-6' : 'h-8 w-8',
            activeAppearance.iconBadge,
          )}
        >
          <ActiveIcon className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
        </span>

        <span className="min-w-0 flex-1">
          <span className={cn('block truncate font-semibold text-foreground', compact ? 'text-xs' : 'text-sm')}>
            {activeLabel}
          </span>
          {!compact && activeDescription && (
            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
              {activeDescription}
            </span>
          )}
        </span>

        <ChevronDown
          className={cn(
            'h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150',
            isOpen && 'rotate-180',
          )}
        />
      </button>

      {isOpen && anchor && createPortal(
        <div data-escape-layer="true">
          <ComposerMenuSurface
            anchor={{
              ...anchor,
              maxWidth: triggerWidth
                ? Math.max(triggerWidth, anchor.maxWidth)
                : anchor.maxWidth,
            }}
            menuRef={menuRef}
            ariaLabel={heading || ariaLabel}
            className="z-[10001]"
          >
            <div style={triggerWidth ? { minWidth: `${Math.min(triggerWidth - 8, 420)}px` } : undefined}>
              {heading && <ComposerMenuHeading>{heading}</ComposerMenuHeading>}
              {modes.map((mode) => {
                const appearance = getPermissionModeAppearance(mode);
                const ModeIcon = appearance.icon;
                return (
                  <ComposerMenuItem
                    key={mode}
                    icon={<ModeIcon className="h-4 w-4" />}
                    label={resolveLabel(mode)}
                    description={resolveDescription(mode)}
                    isSelected={mode === value}
                    onSelect={() => {
                      onChange(mode);
                      setIsOpen(false);
                    }}
                    className={appearance.item}
                  />
                );
              })}
            </div>
          </ComposerMenuSurface>
        </div>,
        document.body,
      )}
    </>
  );
}
