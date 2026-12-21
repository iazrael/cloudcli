import { useEffect, useState } from 'react';
import { Bot } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import type { BotSummary } from '@/shared/types';

type ProjectDeleteBotsWarningProps = {
  projectPath: string;
  isArchived: boolean;
};

/**
 * Used by SidebarModals inside the project deletion confirmation dialog to list
 * any Bots (and their memory ledgers) that permanent deletion will destroy.
 */
export function ProjectDeleteBotsWarning({
  projectPath,
  isArchived,
}: ProjectDeleteBotsWarningProps) {
  const { t } = useTranslation('bots');
  // Bots belonging to the project being deleted, tagged with the path they were loaded for.
  const [loadedState, setLoadedState] = useState<{ projectPath: string; bots: BotSummary[] } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.bots
      .list({ projectPath, includeArchived: true })
      .then(async (response) => {
        if (!response.ok) {
          return [];
        }
        const payload = (await response.json()) as { data?: { bots?: BotSummary[] } };
        return Array.isArray(payload.data?.bots) ? payload.data.bots : [];
      })
      .then((loaded) => {
        if (!cancelled) {
          setLoadedState({ projectPath, bots: loaded });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadedState({ projectPath, bots: [] });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  const loading = loadedState?.projectPath !== projectPath;
  const bots = loading ? [] : loadedState.bots;

  if (loading) {
    return (
      <p className="mt-2.5 text-xs text-muted-foreground">
        {t('projectDelete.loading')}
      </p>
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
