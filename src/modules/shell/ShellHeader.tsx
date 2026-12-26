import { Palette, RotateCcw, Shield, ShieldOff, X } from 'lucide-react';

import { cn } from '@/shared/utils';

type ShellHeaderProps = {
  isConnected: boolean;
  isInitialized: boolean;
  isRestarting: boolean;
  hasSession: boolean;
  sessionDisplayNameShort: string | null;
  onDisconnect: () => void;
  onRestart: () => void;
  statusNewSessionText: string;
  statusInitializingText: string;
  statusRestartingText: string;
  showThemeRestartHint: boolean;
  themeRestartHintText: string;
  disconnectLabel: string;
  disconnectTitle: string;
  restartLabel: string;
  restartTitle: string;
  disableRestart: boolean;
  showBypassToggle: boolean;
  bypassEnabled: boolean;
  onToggleBypass: () => void;
  bypassLabel: string;
  bypassTitle: string;
  collapsedOnMobile?: boolean;
};

/** Rendered by Shell above the terminal to show connection status, the restart/disconnect actions and the theme restart hint. */
export default function ShellHeader({
  isConnected,
  isInitialized,
  isRestarting,
  hasSession,
  sessionDisplayNameShort,
  onDisconnect,
  onRestart,
  statusNewSessionText,
  statusInitializingText,
  statusRestartingText,
  showThemeRestartHint,
  themeRestartHintText,
  disconnectLabel,
  disconnectTitle,
  restartLabel,
  restartTitle,
  disableRestart,
  showBypassToggle,
  bypassEnabled,
  onToggleBypass,
  bypassLabel,
  bypassTitle,
  collapsedOnMobile = false,
}: ShellHeaderProps) {
  return (
    <div
      data-testid="shell-header"
      data-mobile-collapsed={collapsedOnMobile || undefined}
      className={cn(
        'flex-shrink-0 border-b border-border/60 bg-muted/30 px-2.5 py-1 sm:px-3.5 sm:py-1.5',
        collapsedOnMobile && 'hidden md:block',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        {/* min-w-0 lets the status texts shrink (ellipsis) so the action
            buttons keep their one-line labels on narrow portrait screens. */}
        <div className="flex min-w-0 items-center gap-1.5">
          <div
            className={`h-2 w-2 flex-shrink-0 rounded-full ${
              isConnected ? 'bg-emerald-500' : 'bg-muted-foreground/45'
            }`}
          />

          {hasSession && sessionDisplayNameShort && (
            <span className="truncate font-mono text-[11px] font-medium text-primary">
              ({sessionDisplayNameShort}...)
            </span>
          )}

          {!hasSession && (
            <span className="truncate font-mono text-[11px] font-medium text-muted-foreground">
              {statusNewSessionText}
            </span>
          )}

          {!isInitialized && (
            <span className="truncate text-[11px] text-amber-600 dark:text-amber-400">
              {statusInitializingText}
            </span>
          )}

          {isRestarting && (
            <span className="truncate text-[11px] text-primary">{statusRestartingText}</span>
          )}
        </div>

        {/* flex-shrink-0 + per-button nowrap: CJK labels squeezed to min-content
            used to wrap one character per line on mobile. */}
        <div className="flex flex-shrink-0 items-center gap-1.5">
          {showBypassToggle && (
            <button
              type="button"
              onClick={onToggleBypass}
              aria-pressed={bypassEnabled}
              className={cn(
                'inline-flex h-6 flex-shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                bypassEnabled
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300'
                  : 'border-border/80 bg-background/80 text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
              title={bypassTitle}
            >
              {bypassEnabled ? (
                <ShieldOff className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Shield className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{bypassLabel}</span>
            </button>
          )}

          {isConnected && (
            <button
              type="button"
              onClick={onDisconnect}
              className="inline-flex h-6 flex-shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border/80 bg-background/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={disconnectTitle}
            >
              <X className="h-3 w-3" aria-hidden="true" />
              <span>{disconnectLabel}</span>
            </button>
          )}

          <button
            type="button"
            onClick={onRestart}
            disabled={disableRestart}
            className="inline-flex h-6 flex-shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border/80 bg-background/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
            title={restartTitle}
          >
            <RotateCcw
              className={`h-3 w-3 ${isRestarting ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{restartLabel}</span>
          </button>
        </div>
      </div>

      {/* A running Claude CLI keeps the theme it was launched in; Restart applies the new one. */}
      {showThemeRestartHint && (
        <p role="status" className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Palette className="h-3 w-3 flex-shrink-0" aria-hidden="true" />
          <span>{themeRestartHintText}</span>
        </p>
      )}
    </div>
  );
}
