import { useCallback, useState } from 'react';

import type { Project, ProjectSession, ShellLaunchMode } from '@/shared/types';
import { Shell } from '@/modules/shell';
import StandaloneShellEmptyState from '@/modules/standalone-shell/StandaloneShellEmptyState';
import StandaloneShellHeader from '@/modules/standalone-shell/StandaloneShellHeader';

type StandaloneShellProps = {
  project?: Project | null;
  session?: ProjectSession | null;
  command?: string | null;
  isPlainShell?: boolean | null;
  mode?: ShellLaunchMode | null;
  isActive?: boolean;
  autoConnect?: boolean;
  onComplete?: ((exitCode: number) => void) | null;
  onClose?: (() => void) | null;
  title?: string | null;
  className?: string;
  showHeader?: boolean;
  compact?: boolean;
  minimal?: boolean;
};

/** This module's only public export: used by the project-workspace module for its shell tab and by provider-auth to run an interactive login command. */
export default function StandaloneShell({
  project = null,
  session = null,
  command = null,
  isPlainShell = null,
  mode = null,
  isActive = true,
  autoConnect = true,
  onComplete = null,
  onClose = null,
  title = null,
  className = '',
  showHeader = true,
  compact = false,
  minimal = false,
}: StandaloneShellProps) {
  // Tracks whether a command-backed shell reported completion so the standalone header can render a completed badge.
  const [isCompleted, setIsCompleted] = useState(false);

  // Keep `compact` in the public API for compatibility with existing callers.
  void compact;

  const resolvedMode: ShellLaunchMode =
    mode ??
    (command !== null
      ? 'command'
      : isPlainShell === true
        ? 'interactive'
        : 'agent');
  const shouldUsePlainShell = resolvedMode !== 'agent';

  const handleProcessComplete = useCallback(
    (exitCode: number) => {
      setIsCompleted(true);
      onComplete?.(exitCode);
    },
    [onComplete],
  );

  if (!project) {
    return <StandaloneShellEmptyState className={className} />;
  }

  return (
    <div className={`flex h-full w-full flex-col ${className}`}>
      {!minimal && showHeader && title && (
        <StandaloneShellHeader title={title} isCompleted={isCompleted} onClose={onClose} />
      )}

      <div className="min-h-0 w-full flex-1">
        <Shell
          selectedProject={project}
          selectedSession={resolvedMode === 'agent' ? session : null}
          initialCommand={resolvedMode === 'interactive' ? null : command}
          isPlainShell={shouldUsePlainShell}
          mode={resolvedMode}
          isActive={isActive}
          onProcessComplete={handleProcessComplete}
          minimal={minimal}
          autoConnect={minimal ? true : autoConnect}
        />
      </div>
    </div>
  );
}
