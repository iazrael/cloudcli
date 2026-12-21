import { useEffect, useState } from 'react';
import { AlertTriangle, Bot, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { Button } from '@/shared/ui';
import type { BotSummary } from '@/shared/types';
import { readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type ProjectDeleteBotsWarningProps = {
  projectPath: string;
  isArchived: boolean;
};

type LoadedBotsState = {
  requestKey: string;
  bots: BotSummary[];
  error: string | null;
};

/**
 * Used by SidebarModals inside the project deletion confirmation dialog to list
 * any Bots (and their memory ledgers) that permanent deletion will destroy.
 * Never swallows API errors silently — shows an explicit warning and retry action.
 */
export function ProjectDeleteBotsWarning({
  projectPath,
  isArchived,
}: ProjectDeleteBotsWarningProps) {
  const { t } = useTranslation('bots');
  // Retry counter incremented when the user clicks Retry after a lookup failure.
  const [retryToken, setRetryToken] = useState(0);
  // Bots or error belonging to the project being deleted, tagged with the request key.
  const [loadedState, setLoadedState] = useState<LoadedBotsState | null>(null);
  const requestKey = `${projectPath}#${retryToken}`;

  useEffect(() => {
    let cancelled = false;
    void api.bots
      .list({ projectPath, includeArchived: true })
      .then(async (response) => {
        if (!response.ok) {
          const message = await readBotApiErrorMessage(response, `HTTP ${response.status}`);
          if (!cancelled) {
            setLoadedState({ requestKey, bots: [], error: message });
          }
          return;
        }
        const payload = (await response.json()) as { data?: { bots?: BotSummary[] } };
        const bots = Array.isArray(payload.data?.bots) ? payload.data.bots : [];
        if (!cancelled) {
          setLoadedState({ requestKey, bots, error: null });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadedState({
            requestKey,
            bots: [],
            error: err instanceof Error ? err.message : t('projectDelete.loadErrorTitle'),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [projectPath, requestKey, t]);

  const loading = loadedState?.requestKey !== requestKey;
  const bots = loading ? [] : loadedState.bots;
  const loadError = loading ? null : loadedState.error;

  if (loading) {
    return (
      <p className="mt-2.5 text-xs text-muted-foreground">
        {t('projectDelete.loading')}
      </p>
    );
  }

  if (loadError) {
    return (
      <div
        role="alert"
        className="mt-3 rounded-lg border border-amber-300/80 bg-amber-50/80 p-3 text-xs dark:border-amber-800/60 dark:bg-amber-950/35"
      >
        <div className="flex items-start gap-2 text-amber-900 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="font-medium">{t('projectDelete.loadErrorTitle')}</p>
            <p className="text-[11px] text-amber-800/90 dark:text-amber-200/90">
              {t('projectDelete.loadErrorBody')}
            </p>
            <p className="truncate text-[11px] text-amber-700/80 dark:text-amber-300/80">
              {loadError}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRetryToken((count) => count + 1)}
              className="mt-1 h-6 gap-1 border-amber-300 bg-background/80 px-2 text-[11px] text-amber-900 hover:bg-background dark:border-amber-700 dark:text-amber-100"
            >
              <RefreshCw className="h-3 w-3" />
              <span>{t('sidebar.retry')}</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (bots.length === 0) {
    return null;
  }

  return (
    <div className="mt-3 rounded-lg border border-red-200/80 bg-red-50/70 p-3 text-xs dark:border-red-900/60 dark:bg-red-950/30">
      <div className="flex items-start gap-2 text-red-700 dark:text-red-300">
        <Bot className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="font-medium">
            {t('projectDelete.warningTitle', { count: bots.length })}
          </p>
          <ul className="space-y-1">
            {bots.map((bot) => (
              <li key={bot.botId} className="flex items-center justify-between gap-2 text-red-700/90 dark:text-red-200/90">
                <span className="truncate font-medium">{bot.name}</span>
                <span className="flex-shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-[10px] text-red-700 dark:bg-red-900/50 dark:text-red-200">
                  {t(`status.${bot.status}`)}
                </span>
              </li>
            ))}
          </ul>
          {!isArchived && (
            <p className="pt-0.5 text-[11px] text-red-700/80 dark:text-red-300/80">
              {t('projectDelete.archiveKeepNotice')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
