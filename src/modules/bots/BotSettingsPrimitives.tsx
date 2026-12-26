import { HelpCircle } from 'lucide-react';

import { Tooltip } from '@/shared/ui';
import { cn } from '@/shared/utils';

type BotSettingsSwitchProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
};

/**
 * Used internally by `BotAutomationTab` and `BotImChannelsTab` to provide a consistent
 * tactile toggle switch across Bot settings surfaces.
 */
export function BotSettingsSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  size = 'md',
}: BotSettingsSwitchProps) {
  const isSmall = size === 'sm';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex shrink-0 touch-manipulation cursor-pointer items-center rounded-full border-2 transition-colors duration-200',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        isSmall ? 'h-5 w-9' : 'h-6 w-11',
        checked ? 'border-primary bg-primary' : 'border-border bg-muted/90',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <span
        className={cn(
          'pointer-events-none inline-block rounded-full shadow-sm transition-transform duration-200',
          isSmall ? 'h-3.5 w-3.5' : 'h-4 w-4',
          checked
            ? (isSmall ? 'translate-x-4 bg-white' : 'translate-x-5 bg-white')
            : 'translate-x-0.5 bg-foreground/60 dark:bg-foreground/80',
        )}
      />
    </button>
  );
}

type HelpTipProps = {
  content: string;
  position?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
};

/**
 * Used internally by `BotFormModal`, `BotAutomationTab`, and `BotImChannelsTab` to tuck
 * secondary operating rules behind an unobtrusive hover/focus icon instead of walls of prose.
 */
export function HelpTip({ content, position = 'top', className }: HelpTipProps) {
  return (
    <Tooltip
      content={<span className="block max-w-[240px] whitespace-normal text-left leading-relaxed">{content}</span>}
      position={position}
      delay={180}
    >
      <button
        type="button"
        aria-label={content}
        className={cn(
          'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          className,
        )}
      >
        <HelpCircle className="h-3.5 w-3.5" />
      </button>
    </Tooltip>
  );
}
