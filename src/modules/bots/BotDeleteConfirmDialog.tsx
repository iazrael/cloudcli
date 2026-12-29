import { useRef, useState } from 'react';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import type { BotSummary } from '@/shared/types';
import { Button, Dialog, DialogContent } from '@/shared/ui';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type BotDeleteConfirmDialogProps = {
  /** Archived Bot targeted for permanent deletion; `null` keeps the dialog closed. */
  bot: BotSummary | null;
  onClose: () => void;
  /** Called right after `DELETE /api/bots/:botId` succeeds. */
  onDeleted?: (bot: BotSummary, result: { deletedJobCount: number; unboundSessionCount: number }) => void;
};

type BotDeleteConfirmDialogBodyProps = {
  bot: BotSummary;
  onClose: () => void;
  onDeleted?: (bot: BotSummary, result: { deletedJobCount: number; unboundSessionCount: number }) => void;
  onPartialCleanupFailure: (result: { deletedJobCount: number; unboundSessionCount: number }) => void;
};

function BotDeleteConfirmDialogBody({
  bot,
  onClose,
  onDeleted,
  onPartialCleanupFailure,
}: BotDeleteConfirmDialogBodyProps) {
  const { t } = useTranslation('bots');
  // Opt-in checkbox to irreversibly delete `<workspace>/.bot/` (including `.bot/AGENTS.md`, `.bot/MEMORY.md`, and ledger). Project root files stay untouched.
  const [cleanWorkspaceMeta, setCleanWorkspaceMeta] = useState(false);
  // True while `DELETE /api/bots/:botId` is in flight.
  const [deleting, setDeleting] = useState(false);
  // Error message surfaced inside the modal if deletion fails.
  const [error, setError] = useState<string | null>(null);
  // Non-null when the Bot row was deleted from SQLite but removing `<workspace>/.bot/` failed on disk.
  const [partialCleanupError, setPartialCleanupError] = useState<string | null>(null);

  const handleConfirmDelete = async () => {
    setDeleting(true);
    setError(null);
    setPartialCleanupError(null);
    try {
      const response = await api.bots.delete(bot.botId, { cleanWorkspaceMeta });
      if (!response.ok) {
        setError(await readBotApiErrorMessage(response, t('deleteDialog.deleteFailed')));
        return;
      }
      const payload = (await response.json()) as {
        data?: {
          deletedJobCount?: number;
          unboundSessionCount?: number;
          workspaceMetaCleanupError?: string | null;
        };
      };
      const result = {
        deletedJobCount: Number(payload.data?.deletedJobCount ?? 0),
        unboundSessionCount: Number(payload.data?.unboundSessionCount ?? 0),
      };
      const cleanupError = payload.data?.workspaceMetaCleanupError?.trim() || null;
      if (cleanWorkspaceMeta && cleanupError) {
        onPartialCleanupFailure(result);
        setPartialCleanupError(cleanupError);
        return;
      }
      dispatchBotsChanged(bot.botId, 'deleted');
      onDeleted?.(bot, result);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('deleteDialog.deleteFailed'));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <DialogContent className="max-w-md rounded-2xl p-5">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
          <AlertTriangle className="h-4.5 w-4.5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">
            {partialCleanupError ? t('deleteDialog.cleanMetaFailedTitle') : t('deleteDialog.title', { name: bot.name })}
          </h2>
          {!partialCleanupError && (
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              {t('deleteDialog.description')}
            </p>
          )}
        </div>
      </div>

      {partialCleanupError ? (
        <div
          role="alert"
          className="mt-3.5 space-y-1.5 rounded-xl border border-amber-300/80 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200"
        >
          <p className="leading-relaxed">{t('deleteDialog.cleanMetaFailedBody')}</p>
          <p className="break-all font-mono text-[11px] opacity-90">{`${bot.projectPath}/.bot`}</p>
          <p className="break-words text-[11px] opacity-80">{partialCleanupError}</p>
        </div>
      ) : (
        <>
          <ul className="mt-3.5 space-y-1.5 rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
            <li>• {t('deleteDialog.effectRemoveConfig')}</li>
            <li>• {t('deleteDialog.effectKeepSessions')}</li>
            <li>• {t('deleteDialog.effectKeepMarkdown')}</li>
          </ul>

          <label
            className={`mt-3.5 flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-xs text-foreground transition-colors ${
              cleanWorkspaceMeta
                ? 'border-destructive/60 bg-destructive/5'
                : 'border-border/70 hover:bg-accent/40'
            }`}
          >
            <input
              type="checkbox"
              checked={cleanWorkspaceMeta}
              disabled={deleting}
              onChange={(event) => setCleanWorkspaceMeta(event.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-destructive"
            />
            <span className="leading-relaxed">
              <span className="block font-medium">{t('deleteDialog.cleanMetaLabel')}</span>
              <span className="block text-[11px] text-muted-foreground">{t('deleteDialog.cleanMetaHint')}</span>
            </span>
          </label>
        </>
      )}

      {error && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-words">{error}</span>
        </div>
      )}

      <div className="mt-5 flex items-center justify-end gap-2">
        {partialCleanupError ? (
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('deleteDialog.closeAfterPartialFailure')}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={onClose}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              className="gap-1.5"
            >
              {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              <span>{deleting ? t('actions.deleting') : t('deleteDialog.confirmAction')}</span>
            </Button>
          </>
        )}
      </div>
    </DialogContent>
  );
}

/**
 * Confirmation dialog for permanently deleting an already-archived Bot.
 * Used by `SidebarBotsList` and `BotSessionBar`.
 */
export function BotDeleteConfirmDialog({
  bot,
  onClose,
  onDeleted,
}: BotDeleteConfirmDialogProps) {
  const pendingDeletedRef = useRef<{
    bot: BotSummary;
    result: { deletedJobCount: number; unboundSessionCount: number };
  } | null>(null);

  const handleClose = () => {
    const pending = pendingDeletedRef.current;
    if (pending) {
      pendingDeletedRef.current = null;
      dispatchBotsChanged(pending.bot.botId, 'deleted');
      onDeleted?.(pending.bot, pending.result);
    }
    onClose();
  };

  return (
    <Dialog open={bot !== null} onOpenChange={(open) => { if (!open) handleClose(); }}>
      {bot && (
        <BotDeleteConfirmDialogBody
          key={bot.botId}
          bot={bot}
          onClose={handleClose}
          onDeleted={onDeleted}
          onPartialCleanupFailure={(result) => {
            pendingDeletedRef.current = { bot, result };
          }}
        />
      )}
    </Dialog>
  );
}
