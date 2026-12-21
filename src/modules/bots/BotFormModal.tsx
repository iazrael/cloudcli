import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import ReactDOM from 'react-dom';
import { AlertTriangle, Bot, Info, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { BOT_COORDINATOR_PROVIDERS, BOT_SOUL_PROMPT_MAX_CHARS } from '@/shared/constants';
import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { Button, Input } from '@/shared/ui';
import type {
  BotCoordinatorProvider,
  BotSummary,
  CreateBotPayload,
  Project,
  UpdateBotPayload,
} from '@/shared/types';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type BotFormModalProps = {
  isOpen: boolean;
  /** Existing Bot when editing; null when creating a new Bot. */
  bot: BotSummary | null;
  /** Projects available for selection when creating a Bot. */
  projects: Project[];
  /** Default project path preselected in create mode. */
  defaultProjectPath?: string;
  onClose: () => void;
  onSaved?: (savedBot: BotSummary, meta: { l0Changed: boolean }) => void;
};

const PERMISSION_OPTIONS = [
  { value: 'default', labelKey: 'permissions.default' },
  { value: 'acceptEdits', labelKey: 'permissions.acceptEdits' },
  { value: 'plan', labelKey: 'permissions.plan' },
  { value: 'bypassPermissions', labelKey: 'permissions.bypassPermissions' },
] as const;

/**
 * Used internally by `SidebarBotsList` and `BotSessionBar` to create or configure
 * a project-scoped Bot with explicit unattended-bypass elevation confirmation.
 */
export function BotFormModal(props: BotFormModalProps) {
  if (!props.isOpen) {
    return null;
  }
  const modalKey = props.bot
    ? `edit:${props.bot.botId}:${props.bot.updatedAt}`
    : `new:${props.defaultProjectPath ?? ''}`;
  return <BotFormModalContent key={modalKey} {...props} />;
}

function BotFormModalContent({
  bot,
  projects,
  defaultProjectPath,
  onClose,
  onSaved,
}: BotFormModalProps) {
  const { t } = useTranslation('bots');

  const initialProjectPath = bot?.projectPath ?? defaultProjectPath ?? projects[0]?.fullPath ?? '';

  // Selected project path for create mode (immutable after creation).
  const [projectPath, setProjectPath] = useState(initialProjectPath);
  // Display name of the Bot.
  const [name, setName] = useState(bot?.name ?? '');
  // Optional stable project-scoped slug identifier.
  const [slug, setSlug] = useState(bot?.slug ?? '');
  // Default coordinator provider backing new sessions for this Bot.
  const [defaultProvider, setDefaultProvider] = useState<BotCoordinatorProvider>(bot?.defaultProvider ?? 'zcode');
  // Optional default model id overriding engine defaults.
  const [defaultModel, setDefaultModel] = useState(bot?.defaultModel ?? '');
  // Optional default reasoning effort level.
  const [defaultEffort, setDefaultEffort] = useState(bot?.defaultEffort ?? '');
  // Permission mode ceiling enforced on every turn and propagated to delegated Workers.
  const [permissionMode, setPermissionMode] = useState(bot?.permissionMode ?? 'default');
  // Explicit risk acknowledgement required before persisting `bypassPermissions`.
  const [elevationConfirmed, setElevationConfirmed] = useState(bot?.permissionMode === 'bypassPermissions');
  // Fixed L0 persona & operating instructions frozen per session.
  const [soulPrompt, setSoulPrompt] = useState(bot?.soulPrompt ?? '');
  // True while the create/update HTTP request is running.
  const [saving, setSaving] = useState(false);
  // Validation or API error shown at the bottom of the modal.
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useTopEscapeLayer(dialogRef, !saving, onClose);

  const availableProviders = BOT_COORDINATOR_PROVIDERS;

  const isEditing = Boolean(bot);
  const isReadOnly = Boolean(bot && bot.status !== 'active');
  const isBypassMode = permissionMode === 'bypassPermissions';
  const l0Changed = Boolean(bot && !isReadOnly && soulPrompt.trim() !== bot.soulPrompt.trim());

  const handlePermissionChange = (nextMode: string) => {
    if (isReadOnly) {
      return;
    }
    setPermissionMode(nextMode);
    if (nextMode !== 'bypassPermissions') {
      setElevationConfirmed(false);
    } else if (bot?.permissionMode !== 'bypassPermissions') {
      setElevationConfirmed(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isReadOnly) {
      return;
    }
    setError(null);

    if (!isEditing && !projectPath.trim()) {
      setError(t('form.errors.projectRequired'));
      return;
    }
    if (!name.trim()) {
      setError(t('form.errors.nameRequired'));
      return;
    }
    if (isBypassMode && !elevationConfirmed) {
      setError(t('form.errors.elevationConfirmRequired'));
      return;
    }

    setSaving(true);
    try {
      let response: Response;
      if (bot) {
        const patch: UpdateBotPayload = {
          name: name.trim(),
          slug: slug.trim() || undefined,
          defaultProvider,
          defaultModel: defaultModel.trim() || null,
          defaultEffort: defaultEffort.trim() || null,
          permissionMode,
          ...(isBypassMode ? { allowUnattendedElevation: true } : {}),
          soulPrompt,
        };
        response = await api.bots.update(bot.botId, patch);
      } else {
        const body: CreateBotPayload = {
          projectPath: projectPath.trim(),
          name: name.trim(),
          slug: slug.trim() || undefined,
          defaultProvider,
          defaultModel: defaultModel.trim() || null,
          defaultEffort: defaultEffort.trim() || null,
          permissionMode,
          ...(isBypassMode ? { allowUnattendedElevation: true } : {}),
          soulPrompt,
        };
        response = await api.bots.create(body);
      }

      if (!response.ok) {
        setError(await readBotApiErrorMessage(response, t('form.errors.saveFailed')));
        return;
      }

      const payload = (await response.json()) as { data?: { bot?: BotSummary } };
      const savedBot = payload.data?.bot;
      if (savedBot) {
        dispatchBotsChanged(savedBot.botId);
        onSaved?.(savedBot, { l0Changed });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('form.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      ref={dialogRef}
      data-escape-layer="true"
      aria-modal="true"
      role="dialog"
      aria-label={isEditing ? t('form.editTitle') : t('form.createTitle')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Bot className="h-4 w-4" />
            </span>
            <h2 className="text-base font-semibold text-foreground">
              {isEditing ? t('form.editTitle') : t('form.createTitle')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label={t('actions.close')}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {isReadOnly && (
              <div className="flex items-start gap-2 rounded-md border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
                <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
                <span>{t('form.archivedReadOnlyNotice')}</span>
              </div>
            )}

            {!isEditing && (
              <div className="space-y-1.5">
                <label htmlFor="bot-form-project" className="block text-xs font-medium text-foreground">
                  {t('form.projectLabel')}
                </label>
                <select
                  id="bot-form-project"
                  value={projectPath}
                  onChange={(event) => setProjectPath(event.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none"
                >
                  {projects.map((project) => (
                    <option key={project.projectId} value={project.fullPath}>
                      {project.displayName} ({project.fullPath})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="bot-form-name" className="block text-xs font-medium text-foreground">
                  {t('form.nameLabel')}
                </label>
                <Input
                  id="bot-form-name"
                  value={name}
                  disabled={isReadOnly}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t('form.namePlaceholder')}
                  maxLength={80}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bot-form-slug" className="block text-xs font-medium text-foreground">
                  {t('form.slugLabel')}
                </label>
                <Input
                  id="bot-form-slug"
                  value={slug}
                  disabled={isReadOnly}
                  onChange={(event) => setSlug(event.target.value)}
                  placeholder={t('form.slugPlaceholder')}
                  maxLength={64}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="bot-form-provider" className="block text-xs font-medium text-foreground">
                  {t('form.providerLabel')}
                </label>
                <select
                  id="bot-form-provider"
                  value={defaultProvider}
                  disabled={isReadOnly}
                  onChange={(event) => setDefaultProvider(event.target.value as BotCoordinatorProvider)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
                >
                  {availableProviders.map((providerId) => (
                    <option key={providerId} value={providerId}>
                      {getProviderDisplayName(providerId)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bot-form-permission" className="block text-xs font-medium text-foreground">
                  {t('form.permissionLabel')}
                </label>
                <select
                  id="bot-form-permission"
                  value={permissionMode}
                  disabled={isReadOnly}
                  onChange={(event) => handlePermissionChange(event.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
                >
                  {PERMISSION_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {!isBypassMode ? (
              <p className="text-xs text-muted-foreground">{t('form.permissionDefaultHint')}</p>
            ) : (
              <div className="rounded-lg border border-amber-300/80 bg-amber-50/80 p-3 text-xs dark:border-amber-700/60 dark:bg-amber-950/30">
                <div className="flex items-start gap-2 text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="space-y-2">
                    <p className="font-semibold">{t('form.elevationWarningTitle')}</p>
                    <p className="leading-relaxed text-amber-800/90 dark:text-amber-200/90">
                      {t('form.elevationWarningBody')}
                    </p>
                    <label className="flex cursor-pointer items-start gap-2 pt-0.5 font-medium">
                      <input
                        type="checkbox"
                        checked={elevationConfirmed}
                        disabled={isReadOnly}
                        onChange={(event) => setElevationConfirmed(event.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 rounded border-amber-500 accent-amber-600 disabled:cursor-not-allowed disabled:opacity-70"
                      />
                      <span>{t('form.elevationConfirmLabel')}</span>
                    </label>
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="bot-form-model" className="block text-xs font-medium text-foreground">
                  {t('form.modelLabel')}
                </label>
                <Input
                  id="bot-form-model"
                  value={defaultModel}
                  disabled={isReadOnly}
                  onChange={(event) => setDefaultModel(event.target.value)}
                  placeholder={t('form.modelPlaceholder')}
                  maxLength={200}
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="bot-form-effort" className="block text-xs font-medium text-foreground">
                  {t('form.effortLabel')}
                </label>
                <Input
                  id="bot-form-effort"
                  value={defaultEffort}
                  disabled={isReadOnly}
                  onChange={(event) => setDefaultEffort(event.target.value)}
                  placeholder={t('form.effortPlaceholder')}
                  maxLength={64}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="bot-form-soul" className="block text-xs font-medium text-foreground">
                  {t('form.soulPromptLabel')}
                </label>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {t('form.charCount', { count: soulPrompt.length, max: BOT_SOUL_PROMPT_MAX_CHARS })}
                </span>
              </div>
              <textarea
                id="bot-form-soul"
                value={soulPrompt}
                disabled={isReadOnly}
                onChange={(event) => setSoulPrompt(event.target.value)}
                placeholder={t('form.soulPromptPlaceholder')}
                maxLength={BOT_SOUL_PROMPT_MAX_CHARS}
                rows={5}
                className="w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
              />
              <p className="text-[11px] text-muted-foreground">{t('form.soulPromptHint')}</p>
              {l0Changed && (
                <div className="flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50/70 px-2.5 py-2 text-xs text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-300">
                  <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                  <span>{t('form.l0EditBanner')}</span>
                </div>
              )}
            </div>

            {error && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                {error}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
            <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
              {isReadOnly ? t('actions.close') : t('actions.cancel')}
            </Button>
            {!isReadOnly && (
              <Button type="submit" disabled={saving || (isBypassMode && !elevationConfirmed)}>
                {saving ? t('actions.saving') : isEditing ? t('actions.save') : t('actions.create')}
              </Button>
            )}
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined'
    ? ReactDOM.createPortal(modalContent, document.body)
    : modalContent;
}
