import { Loader2, RotateCcw, Terminal } from 'lucide-react';

type ShellConnectionOverlayProps = {
  mode: 'loading' | 'connect' | 'connecting';
  isReconnect?: boolean;
  description: string;
  loadingLabel: string;
  connectLabel: string;
  connectTitle: string;
  connectingLabel: string;
  onConnect: () => void;
};

/** Rendered by Shell on top of the terminal to show connect/loading state until the shell session is live. */
export default function ShellConnectionOverlay({
  mode,
  isReconnect = false,
  description,
  loadingLabel,
  connectLabel,
  connectTitle,
  connectingLabel,
  onConnect,
}: ShellConnectionOverlayProps) {
  if (mode === 'loading') {
    return (
      <div className="absolute inset-0 z-20 flex items-center justify-center bg-card/90">
        <div className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
          <span>{loadingLabel}</span>
        </div>
      </div>
    );
  }

  if (mode === 'connect') {
    return (
      <div className="absolute inset-0 z-20 flex items-center justify-center bg-card/90 p-6">
        <div className="flex w-full max-w-md flex-col items-center gap-3 text-center">
          <button
            type="button"
            onClick={onConnect}
            className="pointer-events-auto inline-flex min-h-10 w-full max-w-xs cursor-pointer items-center justify-center gap-2 rounded-md border border-primary bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card active:bg-primary/80"
            title={connectTitle}
          >
            {isReconnect ? (
              <RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <Terminal className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">{connectLabel}</span>
          </button>
          <p className="max-w-md break-words px-2 text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-card/90 p-6">
      <div className="flex w-full max-w-md flex-col items-center gap-3 text-center">
        <div className="flex items-center justify-center gap-2 text-amber-600 dark:text-amber-400">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span className="text-sm font-medium">{connectingLabel}</span>
        </div>
        <p className="max-w-md break-words px-2 text-xs leading-5 text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}
