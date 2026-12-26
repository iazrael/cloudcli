import { useCallback, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/shared/ui/Button';
import { cn } from '@/shared/utils';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';

export type ConfirmOptions = {
  /** Heading line — the action being confirmed, phrased as the app would ask it. */
  title: string;
  /** Optional supporting sentence describing exactly what will happen. */
  description?: string;
  /** Confirm button label; defaults to the shared "OK". */
  confirmLabel?: string;
  /** Cancel button label; defaults to the shared "Cancel". */
  cancelLabel?: string;
  /** Renders the confirm button in the destructive style, for deletions and forced cleanups. */
  danger?: boolean;
};

type PendingConfirm = ConfirmOptions & {
  /** Resolves the promise `confirm()` returned; called once by settle(). */
  resolve: (confirmed: boolean) => void;
};

/**
 * Promise-based confirmation dialog for imperative call sites (`if (!(await
 * confirm(...))) return;`), replacing native `window.confirm` with the app's
 * Dialog shell. Consumers render the returned `dialog` element once; it draws
 * nothing while no confirmation is pending. Used by chat, settings,
 * code-editor, and the executions orchestration panel.
 */
export function useConfirmDialog(presentation?: {
  /** Only nested consumers opt into their host's higher modal layer. */
  wrapperClassName?: string;
  contentClassName?: string;
  escapeLayer?: boolean;
}) {
  const { t } = useTranslation('common');
  const titleId = useId();
  const descriptionId = useId();
  // Holds the single pending confirmation; null renders nothing. One at a
  // time by design — a second confirm() replaces the first and resolves it
  // as cancelled, so the abandoned branch can never hang.
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>((resolve) => {
    setPending((current) => {
      current?.resolve(false);
      return { ...options, resolve };
    });
  }), []);

  const settle = useCallback((confirmed: boolean) => {
    setPending((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const dialog = (
    <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) settle(false); }}>
      <DialogContent
        wrapperClassName={presentation?.wrapperClassName}
        className={cn('max-w-sm rounded-2xl p-5', presentation?.contentClassName)}
        data-escape-layer={presentation?.escapeLayer ? '' : undefined}
        aria-labelledby={titleId}
        aria-describedby={pending?.description ? descriptionId : undefined}
      >
        <h2 id={titleId} className="text-sm font-semibold text-foreground">{pending?.title}</h2>
        {pending?.description && (
          <p id={descriptionId} className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{pending.description}</p>
        )}
        <div className="mt-5 flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => settle(false)}>
            {pending?.cancelLabel ?? t('buttons.cancel')}
          </Button>
          <Button
            type="button"
            variant={pending?.danger ? 'destructive' : 'default'}
            size="sm"
            onClick={() => settle(true)}
          >
            {pending?.confirmLabel ?? t('buttons.confirm')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );

  return { confirm, dialog };
}
