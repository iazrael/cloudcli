import { useCallback, useState } from 'react';
import { AlertTriangle, BookOpen, Bot, Info, Play, Settings2, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { Project } from '@/shared/types';
import { BotDeleteConfirmDialog } from '@/modules/bots/BotDeleteConfirmDialog';
import { BotFormModal } from '@/modules/bots/BotFormModal';
import { useBotDetail } from '@/modules/bots/hooks/useBotDetail';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type BotSessionBarProps = {
  botId: string;
  selectedProject: Project;
  /** Live permission mode selected in the chat composer so the header reflects interactive turns accurately. */
  currentPermissionMode?: string;
  isMemoryPanelOpen: boolean;
  onToggleMemoryPanel: () => void;
  /** Sends a conversational L0 persona-refinement prompt into the active Bot session. */
  onTunePersona?: () => void;
};

/**
 * Used by ChatInterface at the top of a Bot-bound conversation to display the
 * owning Bot badge, status, effective session permission mode, docked Workbench & Memory toggle,
 * configuration trigger, and read-only archive notice.
 */
export function BotSessionBar({
  botId,
  selectedProject,
  currentPermissionMode,
  isMemoryPanelOpen,
  onToggleMemoryPanel,
  onTunePersona,
}: BotSessionBarProps) {
  const { t } = useTranslation('bots');
  const { bot, reload } = useBotDetail(botId);

  // Controls visibility of the inline Bot configuration modal.
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  // Controls visibility of the permanent-deletion confirmation dialog for archived Bots.
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  // True while restoring an archived Bot directly from the banner.
  const [resuming, setResuming] = useState(false);
  // Visible error banner when restoring an archived Bot fails.
  const [resumeError, setResumeError] = useState<string | null>(null);
  // Informational notice after saving L0 edits so the user knows `/clear` is required.
  const [l0Notice, setL0Notice] = useState<string | null>(null);

  const handleResume = useCallback(async () => {
    setResuming(true);
    setResumeError(null);
    try {
      const response = await api.bots.resume(botId);
      if (!response.ok) {
        setResumeError(await readBotApiErrorMessage(response, t('sessionBar.resumeFailed')));
        return;
      }
      dispatchBotsChanged(botId);
      await reload();
    } catch (err) {
      setResumeError(err instanceof Error ? err.message : t('sessionBar.resumeFailed'));
    } finally {
      setResuming(false);
    }
  }, [botId, reload, t]);

  if (!bot) {
    return null;
  }

  const isInactive = bot.status !== 'active';
  const effectivePermissionMode = currentPermissionMode?.trim() || bot.permissionMode;
  const permissionLabel = t(`permissions.${effectivePermissionMode}`, { defaultValue: effectivePermissionMode });
  const unattendedCeilingLabel = t(`permissions.${bot.permissionMode}`, { defaultValue: bot.permissionMode });
  const permissionTitle = effectivePermissionMode !== bot.permissionMode
    ? t('sessionBar.permissionTooltip', {
        current: permissionLabel,
        unattended: unattendedCeilingLabel,
        defaultValue: 'Current chat: {{current}} · Unattended schedules limit: {{unattended}}',
      })
    : undefined;
  const providerLabel = getProviderDisplayName(bot.defaultProvider);

  return (
    <div className="flex-shrink-0 border-b border-border/60 bg-background/95">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Bot className="h-3.5 w-3.5" />
          </span>
          <span className="truncate text-sm font-semibold text-foreground">{bot.name}</span>
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
              bot.status === 'active'
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'bg-muted text-muted-foreground',
            )}
          >
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                bot.status === 'active'
                  ? 'bg-emerald-500'
                  : 'bg-muted-foreground',
              )}
            />
            {t(`status.${bot.status}`)}
          </span>
          <span
            title={permissionTitle}
            className="hidden rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground sm:inline-flex"
          >
            {providerLabel} · {permissionLabel}
          </span>
        </div>

        <div className="flex flex-shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={isMemoryPanelOpen}
            onClick={onToggleMemoryPanel}
            className={cn(
              'h-7 gap-1.5 px-2.5 text-xs',
              isMemoryPanelOpen
                ? 'border border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>{t('actions.workspaceAndMemory')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setIsConfigOpen(true)}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t('actions.configure')}</span>
          </Button>
        </div>
      </div>

      {isInactive && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-200/80 bg-amber-50/80 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              {t('sessionBar.archivedNotice')}
            </span>
          </div>
          <div className="flex flex-shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={resuming}
              onClick={() => void handleResume()}
              className="h-6 gap-1 border-amber-300 bg-background/80 px-2 text-[11px] text-amber-900 hover:bg-background dark:border-amber-700 dark:text-amber-100"
            >
              <Play className="h-3 w-3" />
              <span>{t('sessionBar.resumeNow')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={resuming}
              onClick={() => setIsDeleteOpen(true)}
              className="h-6 gap-1 border-destructive/40 bg-background/80 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="h-3 w-3" />
              <span>{t('sessionBar.deleteNow')}</span>
            </Button>
          </div>
        </div>
      )}

      {resumeError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-t border-red-200/80 bg-red-50/85 px-3 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 sm:px-4"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="truncate">{resumeError}</span>
          </div>
          <button
            type="button"
            aria-label={t('actions.close')}
            onClick={() => setResumeError(null)}
            className="flex-shrink-0 text-red-600/70 hover:text-red-800 dark:text-red-300"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {l0Notice && (
        <div className="flex items-center justify-between gap-2 border-t border-blue-200/70 bg-blue-50/75 px-3 py-1.5 text-xs text-blue-700 dark:border-blue-900/60 dark:bg-blue-950/35 dark:text-blue-300 sm:px-4">
          <div className="flex items-center gap-1.5">
            <Info className="h-3.5 w-3.5 flex-shrink-0" />
            <span>{l0Notice}</span>
          </div>
          <button
            type="button"
            onClick={() => setL0Notice(null)}
            className="text-blue-600/70 hover:text-blue-800 dark:text-blue-300"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <BotFormModal
        isOpen={isConfigOpen}
        bot={bot}
        projects={[selectedProject]}
        defaultProjectPath={selectedProject.fullPath}
        onClose={() => setIsConfigOpen(false)}
        onTunePersona={onTunePersona}
        onSaved={(_saved, { l0Changed }) => {
          if (l0Changed) {
            setL0Notice(t('notices.l0SavedHint'));
          }
        }}
      />

      <BotDeleteConfirmDialog
        bot={isDeleteOpen ? bot : null}
        onClose={() => setIsDeleteOpen(false)}
      />
    </div>
  );
}
