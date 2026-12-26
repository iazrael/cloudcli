import { HelpCircle } from 'lucide-react';

import { Tooltip } from '@/shared/ui/Tooltip';
import { cn } from '@/shared/utils';

type HelpTipProps = {
  content: string;
  position?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
};

/**
 * Used by the bots, settings, and scheduled-jobs modules to tuck secondary
 * operating rules behind an unobtrusive hover/focus icon instead of walls of prose.
 */
export function HelpTip({ content, position = 'top', className }: HelpTipProps) {
  return (
    <Tooltip
      content={<span className="block max-w-[260px] whitespace-normal text-left leading-relaxed">{content}</span>}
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
