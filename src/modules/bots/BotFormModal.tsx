import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import ReactDOM from 'react-dom';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  Folder,
  FolderPlus,
  Info,
  Loader2,
  MessageSquare,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import {
  BOT_COORDINATOR_PROVIDERS,
  DEFAULT_EFFORT_VALUE,
  DEPTH_TIER_DEFAULTS,
  EFFORT_MODE_TITLES,
} from '@/shared/constants';
import { useProviderModelCatalog } from '@/shared/hooks/useProviderModelCatalog';
import { useTopEscapeLayer } from '@/shared/hooks/useTopEscapeLayer';
import { PROVIDER_FALLBACK_CATALOG } from '@/shared/providerCatalogFallback';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { readSelectedProvider } from '@/shared/selectedProvider';
import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogContent,
  DialogTitle,
  Input,
  LLMProviderLogo,
  UnifiedModelPicker,
} from '@/shared/ui';
import { partitionEffortOptions } from '@/shared/ui/composerModelPickerUtils';
import { cn, findCatalogModelOption } from '@/shared/utils';
import type {
  BotCoordinatorProvider,
  BotSummary,
  CreateBotPayload,
  LLMProvider,
  Project,
  UpdateBotPayload,
} from '@/shared/types';
import { BotAutomationTab } from '@/modules/bots/BotAutomationTab';
import { BotImChannelsTab } from '@/modules/bots/BotImChannelsTab';
import { HelpTip } from '@/modules/bots/BotSettingsPrimitives';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';
import { useProviderAuthStatus } from '@/modules/provider-auth';

type BotFormModalProps = {
  isOpen: boolean;
  /** Existing Bot when editing; null when creating a new Bot. */
  bot: BotSummary | null;
  /** Projects available for selection when creating a Bot. */
  projects: Project[];
  /** Known Bots used to mark already-occupied workspaces (`1 workspace ↔ 1 Bot`). */
  existingBots?: readonly BotSummary[];
  /** Default project path preselected in create mode. */
  defaultProjectPath?: string;
  onClose: () => void;
  onSaved?: (savedBot: BotSummary, meta: { isNew: boolean }) => void;
  /** Invoked after a workspace directory is created inline so the sidebar can refresh its project list. */
  onProjectCreated?: (project: Project) => void;
  /** Invoked in edit mode when the user chooses to refine the Bot's persona conversationally. */
  onTunePersona?: () => void;
  /** Invoked in edit mode when the user chooses to inspect or edit `<workspace>/AGENTS.md` in the editor. */
  onOpenAgentsFile?: () => void;
};

const PERMISSION_OPTIONS = [
  {
    value: 'plan',
    labelKey: 'permissions.plan',
    shortKey: 'permissions.planShort',
    icon: Eye,
    selectedClass: 'border-slate-400/70 bg-slate-500/10 text-slate-800 dark:border-slate-500/60 dark:bg-slate-500/15 dark:text-slate-200',
    iconClass: 'text-slate-600 dark:text-slate-300',
    dotClass: 'bg-slate-500',
  },
  {
    value: 'default',
    labelKey: 'permissions.default',
    shortKey: 'permissions.defaultShort',
    icon: ShieldCheck,
    selectedClass: 'border-sky-500/60 bg-sky-500/10 text-sky-900 dark:border-sky-400/50 dark:bg-sky-500/15 dark:text-sky-200',
    iconClass: 'text-sky-600 dark:text-sky-400',
    dotClass: 'bg-sky-500',
  },
  {
    value: 'acceptEdits',
    labelKey: 'permissions.acceptEdits',
    shortKey: 'permissions.acceptEditsShort',
    icon: Zap,
    selectedClass: 'border-primary/60 bg-primary/10 text-primary dark:border-primary/50 dark:bg-primary/15',
    iconClass: 'text-primary',
    dotClass: 'bg-primary',
  },
  {
    value: 'bypassPermissions',
    labelKey: 'permissions.bypassPermissions',
    shortKey: 'permissions.bypassPermissionsShort',
    icon: ShieldAlert,
    selectedClass: 'border-amber-500/70 bg-amber-500/12 text-amber-900 dark:border-amber-500/60 dark:bg-amber-500/15 dark:text-amber-200',
    iconClass: 'text-amber-600 dark:text-amber-400',
    dotClass: 'bg-amber-500',
  },
] as const;

const COORDINATOR_SET: ReadonlySet<string> = new Set(BOT_COORDINATOR_PROVIDERS);

function resolveInitialProvider(bot: BotSummary | null): BotCoordinatorProvider {
  if (bot) {
    return bot.defaultProvider;
  }
  const preferred = readSelectedProvider();
  return COORDINATOR_SET.has(preferred) ? (preferred as BotCoordinatorProvider) : 'zcode';
}

function joinWorkspacePath(root: string, folderName: string): string {
  const cleanName = folderName.trim().replace(/^[/\\]+|[/\\]+$/g, '');
  if (!root.trim()) {
    return cleanName;
  }
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const normalizedRoot = root.replace(/[/\\]+$/, '');
  return `${normalizedRoot}${sep}${cleanName}`;
}

function workspaceSearchFilter(value: string, search: string): number {
  const haystack = value.toLowerCase();
  const tokens = search.toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.every((token) => haystack.includes(token)) ? 1 : 0;
}

/**
 * Used internally by `SidebarBotsList` and `BotSessionBar` to create or configure
 * a project-scoped Bot with fast 3-item creation, inline workspace creation,
 * unified multi-provider model + effort selection, and explicit unattended-bypass confirmation.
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
  existingBots,
  defaultProjectPath,
  onClose,
  onSaved,
  onProjectCreated,
  onTunePersona,
  onOpenAgentsFile,
}: BotFormModalProps) {
  const { t } = useTranslation('bots');
  const { t: tChat } = useTranslation('chat');

  const isEditing = Boolean(bot);
  const isReadOnly = Boolean(bot && bot.status !== 'active');

  // Active settings tab when editing an existing Bot (`general` | `automation` | `im`).
  const [activeSettingsTab, setActiveSettingsTab] = useState<'general' | 'automation' | 'im'>('general');
  // Tracks which edit tabs have been visited so mounted tabs stay alive (no unmount/refetch flicker when switching).
  const [visitedTabs, setVisitedTabs] = useState<Record<'general' | 'automation' | 'im', boolean>>({
    general: true,
    automation: false,
    im: false,
  });

  const handleSelectSettingsTab = (tabKey: 'general' | 'automation' | 'im') => {
    setActiveSettingsTab(tabKey);
    setVisitedTabs((prev) => (prev[tabKey] ? prev : { ...prev, [tabKey]: true }));
  };

  const initialOccupiedPaths = new Set((existingBots ?? []).map((entry) => entry.projectPath));
  const initialProjectPath = bot?.projectPath
    ?? (defaultProjectPath && !initialOccupiedPaths.has(defaultProjectPath) ? defaultProjectPath : undefined)
    ?? projects.find((project) => !initialOccupiedPaths.has(project.fullPath))?.fullPath
    ?? '';

  // All Bots (including archived) loaded in create mode so every occupied workspace is marked unavailable.
  const [fetchedBots, setFetchedBots] = useState<BotSummary[] | null>(null);
  // Projects created inline during this modal session before the parent sidebar refresh completes.
  const [inlineProjects, setInlineProjects] = useState<Project[]>([]);
  // Selected project path for create mode (immutable after creation).
  const [projectPath, setProjectPath] = useState(initialProjectPath);
  // Display name of the Bot.
  const [name, setName] = useState(bot?.name ?? '');
  // Default coordinator provider backing new sessions for this Bot.
  const [defaultProvider, setDefaultProvider] = useState<BotCoordinatorProvider>(() => resolveInitialProvider(bot));
  // Optional default model id overriding engine defaults (empty string means provider default).
  const [defaultModel, setDefaultModel] = useState(bot?.defaultModel ?? '');
  // Optional default reasoning effort level (empty string means model default).
  const [defaultEffort, setDefaultEffort] = useState(bot?.defaultEffort ?? '');
  // Permission mode used as new-session default and unattended schedule ceiling.
  const [permissionMode, setPermissionMode] = useState(bot?.permissionMode ?? 'acceptEdits');
  // Explicit risk acknowledgement required before persisting `bypassPermissions`.
  const [elevationConfirmed, setElevationConfirmed] = useState(bot?.permissionMode === 'bypassPermissions');
  // Controls whether the collapsible Advanced section (permissions) is open in create mode.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Controls visibility of the unified multi-provider model picker dialog.
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // Controls visibility of the custom workspace picker dialog.
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  // Search text inside the workspace picker dialog.
  const [workspaceSearch, setWorkspaceSearch] = useState('');
  // Whether the workspace picker is showing the inline "create new workspace" sub-view.
  const [creatingWorkspaceView, setCreatingWorkspaceView] = useState(false);
  // Server-reported default workspace root path used for quick one-field folder creation.
  const [workspaceRoot, setWorkspaceRoot] = useState<string>('');
  // True while loading the default workspace root from `/api/browse-filesystem`.
  const [loadingWorkspaceRoot, setLoadingWorkspaceRoot] = useState(false);
  // New folder name entered in the inline workspace creator.
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  // Optional custom absolute path override when the user expands custom path input.
  const [customWorkspacePath, setCustomWorkspacePath] = useState('');
  // Toggles between quick folder-name creation and full custom-path input.
  const [useCustomWorkspacePath, setUseCustomWorkspacePath] = useState(false);
  // True while `POST /api/projects/create-project` is running inline.
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  // Error displayed inside the inline workspace creator.
  const [workspaceCreateError, setWorkspaceCreateError] = useState<string | null>(null);
  // True while the create/update Bot HTTP request is running.
  const [saving, setSaving] = useState(false);
  // Validation or API error shown at the bottom of the modal.
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useTopEscapeLayer(dialogRef, !saving && !modelPickerOpen && !workspacePickerOpen, onClose);

  const { catalog: modelCatalog, loading: modelsLoading } = useProviderModelCatalog(
    BOT_COORDINATOR_PROVIDERS,
    !isReadOnly,
  );
  const { providerAuthStatus, refreshProviderAuthStatuses } = useProviderAuthStatus();
  useEffect(() => {
    if (!isReadOnly) {
      void refreshProviderAuthStatuses([...BOT_COORDINATOR_PROVIDERS]);
    }
  }, [isReadOnly, refreshProviderAuthStatuses]);

  const allProjects = useMemo(() => {
    const merged: Project[] = [...projects];
    const seen = new Set(projects.map((project) => project.fullPath));
    for (const extra of inlineProjects) {
      if (!seen.has(extra.fullPath)) {
        merged.unshift(extra);
        seen.add(extra.fullPath);
      }
    }
    return merged;
  }, [inlineProjects, projects]);

  const occupiedByProjectPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of existingBots ?? []) {
      if (!map.has(entry.projectPath)) {
        map.set(entry.projectPath, entry.name);
      }
    }
    for (const entry of fetchedBots ?? []) {
      map.set(entry.projectPath, entry.name);
    }
    return map;
  }, [existingBots, fetchedBots]);

  useEffect(() => {
    if (isEditing) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.bots.list({ includeArchived: true });
        if (cancelled || !response.ok) {
          return;
        }
        const body = (await response.json()) as { data?: { bots?: BotSummary[] } };
        if (!cancelled && Array.isArray(body.data?.bots)) {
          setFetchedBots(body.data.bots);
        }
      } catch {
        // Non-fatal: server-side uniqueness still guards creation if this lookup fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isEditing]);

  const selectedProjectObj = useMemo(
    () => allProjects.find((project) => project.fullPath === projectPath) ?? null,
    [allProjects, projectPath],
  );
  const selectedWorkspaceOccupant = !isEditing && projectPath
    ? occupiedByProjectPath.get(projectPath) ?? null
    : null;

  // Load default workspace root once when entering the inline workspace creation flow.
  useEffect(() => {
    if (!workspacePickerOpen || !creatingWorkspaceView || workspaceRoot) {
      return;
    }
    let cancelled = false;
    void (async () => {
      setLoadingWorkspaceRoot(true);
      try {
        const response = await api.browseFilesystem(null);
        const body = (await response.json()) as { path?: string };
        if (!cancelled && response.ok && typeof body.path === 'string' && body.path.trim()) {
          setWorkspaceRoot(body.path.trim());
        }
      } catch {
        // Fallback to manual path entry if workspace root lookup fails.
      } finally {
        if (!cancelled) {
          setLoadingWorkspaceRoot(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [creatingWorkspaceView, workspacePickerOpen, workspaceRoot]);

  const providerCatalogEntry = modelCatalog[defaultProvider];
  const effectiveModelId = defaultModel.trim()
    || providerCatalogEntry?.DEFAULT
    || PROVIDER_FALLBACK_CATALOG[defaultProvider]?.defaultModel
    || '';

  const activeModelOption = useMemo(
    () => findCatalogModelOption(providerCatalogEntry?.OPTIONS ?? [], effectiveModelId),
    [effectiveModelId, providerCatalogEntry?.OPTIONS],
  );

  const displayModelLabel = activeModelOption?.label || effectiveModelId || t('form.modelPlaceholder');

  const effortPartition = useMemo(
    () => partitionEffortOptions(activeModelOption?.effort?.values ?? [], defaultEffort || DEFAULT_EFFORT_VALUE),
    [activeModelOption?.effort?.values, defaultEffort],
  );

  const effortChoices = useMemo(
    () => [...effortPartition.depthOptions, ...effortPartition.modeOptions],
    [effortPartition.depthOptions, effortPartition.modeOptions],
  );

  const formatEffortLabel = useCallback((value: string): string => {
    if (value === DEFAULT_EFFORT_VALUE) {
      return tChat('composer.effortDefault', { defaultValue: DEPTH_TIER_DEFAULTS.default });
    }
    const depthDefault = DEPTH_TIER_DEFAULTS[value];
    if (depthDefault) {
      return tChat(`composer.effortTier.${value}`, { defaultValue: depthDefault });
    }
    const modeDefault = EFFORT_MODE_TITLES[value];
    if (modeDefault) {
      return tChat(`composer.effortMode.${value}`, { defaultValue: modeDefault });
    }
    return value;
  }, [tChat]);

  const handleModelSelect = useCallback((nextProvider: LLMProvider, nextModel: string) => {
    const coordinatorProvider = COORDINATOR_SET.has(nextProvider)
      ? (nextProvider as BotCoordinatorProvider)
      : defaultProvider;
    setDefaultProvider(coordinatorProvider);
    setDefaultModel(nextModel);

    // Clear effort if the newly selected model does not declare the previous effort value.
    const nextOption = findCatalogModelOption(modelCatalog[coordinatorProvider]?.OPTIONS ?? [], nextModel);
    const nextEffortValues = new Set((nextOption?.effort?.values ?? []).map((entry) => entry.value));
    if (defaultEffort && !nextEffortValues.has(defaultEffort)) {
      setDefaultEffort('');
    }
  }, [defaultEffort, defaultProvider, modelCatalog]);

  const isBypassMode = permissionMode === 'bypassPermissions';
  const personaSummaryText = (bot?.soulPrompt ?? '').trim();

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

  const openWorkspacePicker = () => {
    if (isReadOnly || isEditing) {
      return;
    }
    setWorkspaceCreateError(null);
    setWorkspaceSearch('');
    setCreatingWorkspaceView(allProjects.length === 0);
    setWorkspacePickerOpen(true);
  };

  const handleCreateWorkspace = async () => {
    setWorkspaceCreateError(null);
    const targetPath = useCustomWorkspacePath
      ? customWorkspacePath.trim()
      : joinWorkspacePath(workspaceRoot, newWorkspaceName);
    const customDisplayName = useCustomWorkspacePath
      ? undefined
      : newWorkspaceName.trim() || undefined;

    if (!targetPath || (!useCustomWorkspacePath && !newWorkspaceName.trim())) {
      setWorkspaceCreateError(t('form.errors.workspaceNameRequired'));
      return;
    }
    if (!useCustomWorkspacePath && /[/\\]|\.\./.test(newWorkspaceName.trim())) {
      setWorkspaceCreateError(t('form.errors.workspaceNameInvalid'));
      return;
    }

    setCreatingWorkspace(true);
    try {
      const response = await api.createProject({
        path: targetPath,
        ...(customDisplayName ? { customName: customDisplayName } : {}),
      });
      const body = (await response.json()) as {
        success?: boolean;
        project?: Partial<Project>;
        error?: string | { message?: string; details?: string };
        details?: string;
        message?: string;
      };
      if (!response.ok || !body.project) {
        const msg = (typeof body.details === 'string' && body.details.trim())
          || (typeof body.error === 'string' && body.error.trim())
          || (body.error && typeof body.error === 'object' && (body.error.details || body.error.message))
          || body.message
          || t('form.errors.workspaceCreateFailed');
        setWorkspaceCreateError(String(msg));
        return;
      }

      const resolvedPath = String(body.project.fullPath || body.project.path || targetPath);
      const createdProject: Project = {
        projectId: String(body.project.projectId || resolvedPath),
        displayName: String(
          body.project.displayName
          || customDisplayName
          || resolvedPath.split(/[/\\]/).filter(Boolean).pop()
          || resolvedPath,
        ),
        fullPath: resolvedPath,
        path: resolvedPath,
        sessions: [],
      };
      setInlineProjects((previous) => [createdProject, ...previous.filter((item) => item.fullPath !== createdProject.fullPath)]);
      setProjectPath(createdProject.fullPath);
      setNewWorkspaceName('');
      setCustomWorkspacePath('');
      setUseCustomWorkspacePath(false);
      setCreatingWorkspaceView(false);
      setWorkspacePickerOpen(false);
      onProjectCreated?.(createdProject);
    } catch (err) {
      setWorkspaceCreateError(err instanceof Error ? err.message : t('form.errors.workspaceCreateFailed'));
    } finally {
      setCreatingWorkspace(false);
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
    if (!isEditing && selectedWorkspaceOccupant) {
      setError(t('form.errors.workspaceOccupied', { name: selectedWorkspaceOccupant }));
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
          defaultProvider,
          defaultModel: defaultModel.trim() || null,
          defaultEffort: defaultEffort.trim() || null,
          permissionMode,
          ...(isBypassMode ? { allowUnattendedElevation: true } : {}),
        };
        response = await api.bots.update(bot.botId, patch);
      } else {
        const body: CreateBotPayload = {
          projectPath: projectPath.trim(),
          name: name.trim(),
          defaultProvider,
          defaultModel: defaultModel.trim() || null,
          defaultEffort: defaultEffort.trim() || null,
          permissionMode,
          ...(isBypassMode ? { allowUnattendedElevation: true } : {}),
          soulPrompt: '',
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
        onSaved?.(savedBot, { isNew: !isEditing });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('form.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const permissionSummaryLabel = t(`permissions.${permissionMode}`, { defaultValue: permissionMode });

  const permissionSection = (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">
            {t('form.permissionLabel')}
          </span>
          <HelpTip content={t('form.permissionDefaultHint')} />
        </div>
      </div>

      <div
        role="radiogroup"
        aria-label={t('form.permissionLabel')}
        className="grid grid-cols-2 gap-2"
      >
        {PERMISSION_OPTIONS.map((option) => {
          const selected = permissionMode === option.value;
          const OptionIcon = option.icon;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={isReadOnly}
              onClick={() => handlePermissionChange(option.value)}
              className={cn(
                'group relative flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
                selected
                  ? option.selectedClass
                  : 'border-border/75 bg-background/80 text-foreground hover:border-border hover:bg-accent/40',
              )}
            >
              <span
                className={cn(
                  'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors',
                  selected ? 'bg-background/80 shadow-xs' : 'bg-muted/70 text-muted-foreground group-hover:text-foreground',
                  selected && option.iconClass,
                )}
              >
                <OptionIcon className="h-3.5 w-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-semibold leading-tight">
                  {t(option.labelKey)}
                </span>
                <span
                  className={cn(
                    'mt-0.5 block truncate text-[11px] leading-tight',
                    selected ? 'opacity-80' : 'text-muted-foreground',
                  )}
                >
                  {t(option.shortKey)}
                </span>
              </span>
              {selected && (
                <span className={cn('mt-1 h-2 w-2 shrink-0 rounded-full', option.dotClass)} />
              )}
            </button>
          );
        })}
      </div>

      {isBypassMode && (
        <div className="rounded-xl border border-amber-300/80 bg-amber-50/85 p-3 text-xs dark:border-amber-700/60 dark:bg-amber-950/35">
          <div className="flex items-start gap-2 text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="space-y-2">
              <p className="font-semibold">{t('form.elevationWarningTitle')}</p>
              <p className="leading-relaxed text-amber-800/90 dark:text-amber-200/85">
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
    </div>
  );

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
      <div
        className={cn(
          'flex w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl',
          isEditing ? 'h-[min(680px,88dvh)] max-w-2xl' : 'max-h-[90vh] max-w-lg',
        )}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Bot className="h-4 w-4" />
            </span>
            <h2 className="truncate text-base font-semibold text-foreground">
              {isEditing ? t('form.editTitle') : t('form.createTitle')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label={t('actions.close')}
            className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {isEditing && bot && (
          <div
            role="tablist"
            aria-label={t('form.editTitle')}
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/70 bg-muted/20 px-4 pt-1.5 sm:px-5"
          >
            {(
              [
                { key: 'general', icon: SlidersHorizontal },
                { key: 'automation', icon: Sparkles },
                { key: 'im', icon: MessageSquare },
              ] as const
            ).map(({ key: tabKey, icon: TabIcon }) => {
              const selected = activeSettingsTab === tabKey;
              return (
                <button
                  key={tabKey}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => handleSelectSettingsTab(tabKey)}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition-colors',
                    selected
                      ? 'border-primary text-primary'
                      : 'border-transparent text-muted-foreground hover:text-foreground',
                  )}
                >
                  <TabIcon className="h-3.5 w-3.5" />
                  {t(`settingsTabs.${tabKey}`)}
                </button>
              );
            })}
          </div>
        )}

        {isEditing && bot && visitedTabs.im && (
          <div
            className={cn(
              'min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto',
              activeSettingsTab !== 'im' && 'hidden',
            )}
          >
            <BotImChannelsTab bot={bot} isReadOnly={isReadOnly} />
          </div>
        )}

        {isEditing && bot && visitedTabs.automation && (
          <div
            className={cn(
              'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
              activeSettingsTab !== 'automation' && 'hidden',
            )}
          >
            <BotAutomationTab bot={bot} isReadOnly={isReadOnly} />
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className={cn(
            'flex min-h-0 min-w-0 flex-1 flex-col',
            isEditing && activeSettingsTab !== 'general' && 'hidden',
          )}
        >
          <div className="flex-1 space-y-3.5 overflow-y-auto overflow-x-hidden px-4 py-4 sm:px-5">
            {isReadOnly && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>{t('form.archivedReadOnlyNotice')}</span>
              </div>
            )}

            {/* Group 1: Identity, Workspace & Engine */}
            <section className="space-y-3 rounded-xl border border-border/75 bg-muted/15 p-3.5">
              <div className={cn('grid gap-3', !isEditing ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1')}>
                {/* Bot name */}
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
                    className="h-9 bg-background"
                  />
                </div>

                {/* Workspace directory picker in create mode */}
                {!isEditing && (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-foreground">
                      {t('form.workspaceLabel')}
                    </span>
                    <button
                      type="button"
                      disabled={isReadOnly}
                      onClick={openWorkspacePicker}
                      aria-label={t('form.workspaceLabel')}
                      className="flex h-9 w-full items-center gap-2 rounded-lg border border-input bg-background px-3 text-left text-sm transition-colors hover:border-border hover:bg-accent/40 focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
                    >
                      <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate',
                          selectedProjectObj ? 'font-medium text-foreground' : 'text-muted-foreground',
                        )}
                      >
                        {selectedProjectObj?.displayName || t('form.workspacePlaceholder')}
                      </span>
                      <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                    </button>
                  </div>
                )}
              </div>

              {/* Unified multi-provider model picker + conditional effort pills */}
              <div className="space-y-2 border-t border-border/50 pt-3">
                <span className="block text-xs font-medium text-foreground">
                  {t('form.modelCardLabel')}
                </span>
                <button
                  type="button"
                  disabled={isReadOnly}
                  onClick={() => setModelPickerOpen(true)}
                  aria-label={t('form.modelCardLabel')}
                  className="flex w-full items-center gap-2.5 rounded-lg border border-input bg-background px-2.5 py-2 text-left transition-colors hover:border-border hover:bg-accent/40 focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40">
                    <LLMProviderLogo provider={defaultProvider} className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-sm">
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                        {getProviderDisplayName(defaultProvider)}
                      </span>
                      <span className="truncate font-medium text-foreground">{displayModelLabel}</span>
                    </div>
                  </div>
                  <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                </button>

                {effortChoices.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t('form.effortPillsLabel')}
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {effortChoices.map((option) => {
                        const activeValue = defaultEffort || DEFAULT_EFFORT_VALUE;
                        const isSelected = activeValue === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            disabled={isReadOnly}
                            aria-pressed={isSelected}
                            onClick={() => setDefaultEffort(option.value === DEFAULT_EFFORT_VALUE ? '' : option.value)}
                            className={cn(
                              'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                              isSelected
                                ? 'border-primary/45 bg-primary/12 text-primary shadow-2xs'
                                : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                            )}
                          >
                            {formatEffortLabel(option.value)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {!isEditing ? (
              <>
                <div className="flex items-center gap-2 rounded-xl border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground">
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span>{t('form.createPersonaShortHint')}</span>
                </div>

                {/* Collapsible Advanced settings in create mode */}
                <div className="rounded-xl border border-border/70 bg-muted/15">
                  <button
                    type="button"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((current) => !current)}
                    className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <span className="flex items-center gap-1.5">
                      {advancedOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      {t('form.advancedSettings')}
                    </span>
                    <span className="truncate rounded-full bg-background/80 px-2 py-0.5 text-[11px] font-normal text-muted-foreground ring-1 ring-border/60">
                      {permissionSummaryLabel}
                    </span>
                  </button>

                  {advancedOpen && (
                    <div className="border-t border-border/50 px-3.5 py-3">
                      {permissionSection}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                {/* Group 2: Permission boundary */}
                <section className="rounded-xl border border-border/75 bg-muted/15 p-3.5">
                  {permissionSection}
                </section>

                {/* Group 3: Persona & AGENTS.md quick card */}
                <section className="space-y-2.5 rounded-xl border border-border/75 bg-muted/15 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-foreground">
                        {t('form.soulPromptLabel')}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded bg-background px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground ring-1 ring-border/60">
                        <FileText className="h-2.5 w-2.5" />
                        AGENTS.md
                      </span>
                      {personaSummaryText.length > 0 && (
                        <span className="text-[11px] tabular-nums text-muted-foreground">
                          {t('form.personaCharCount', { count: personaSummaryText.length })}
                        </span>
                      )}
                      <HelpTip content={t('form.soulPromptHint')} />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onTunePersona && !isReadOnly && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onTunePersona();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-primary/30 bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15"
                        >
                          <Sparkles className="h-3 w-3" />
                          <span>{t('actions.tunePersonaInChat')}</span>
                        </button>
                      )}
                      {onOpenAgentsFile && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onOpenAgentsFile();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                        >
                          <FileText className="h-3 w-3 text-muted-foreground" />
                          <span>{t('actions.openAgentsFile')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="rounded-lg border border-border/60 bg-background/75 px-3 py-2">
                    {personaSummaryText.length > 0 ? (
                      <p className="line-clamp-2 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                        {personaSummaryText}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {t('form.personaEmptyHint')}
                      </p>
                    )}
                  </div>
                </section>
              </>
            )}

            {error && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                {error}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-4 py-3 sm:px-5">
            <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
              {isReadOnly ? t('actions.close') : t('actions.cancel')}
            </Button>
            {!isReadOnly && (
              <Button type="submit" disabled={saving || (isBypassMode && !elevationConfirmed)}>
                {saving
                  ? t('actions.saving')
                  : isEditing
                    ? t('actions.save')
                    : t('actions.createAndSetup')}
              </Button>
            )}
          </div>
        </form>
      </div>

      {/* Unified multi-provider model picker filtered to Bot coordinator providers */}
      <UnifiedModelPicker
        open={modelPickerOpen}
        onOpenChange={setModelPickerOpen}
        provider={defaultProvider}
        model={effectiveModelId}
        providerModelCatalog={modelCatalog}
        allowedProviders={BOT_COORDINATOR_PROVIDERS}
        providerAuthStatus={providerAuthStatus}
        loading={modelsLoading}
        onSelect={handleModelSelect}
        dialogTitle={t('form.modelCardLabel')}
      />

      {/* Clean workspace directory picker with inline creation */}
      <Dialog
        open={workspacePickerOpen}
        onOpenChange={(open) => {
          setWorkspacePickerOpen(open);
          if (!open) {
            setWorkspaceSearch('');
            setWorkspaceCreateError(null);
            setCreatingWorkspaceView(false);
          }
        }}
      >
        <DialogContent className="max-w-md overflow-hidden p-0">
          <DialogTitle>{t('form.workspacePickerTitle')}</DialogTitle>
          <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3">
            <div>
              <p className="text-sm font-semibold text-foreground">
                {creatingWorkspaceView
                  ? t('form.newWorkspaceTitle')
                  : t('form.workspacePickerTitle')}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {creatingWorkspaceView
                  ? t('form.newWorkspaceDescription')
                  : t('form.workspacePickerDescription')}
              </p>
            </div>
            {creatingWorkspaceView ? (
              allProjects.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCreatingWorkspaceView(false);
                    setWorkspaceCreateError(null);
                  }}
                  className="h-8 shrink-0 rounded-lg px-2.5 text-xs"
                >
                  {t('actions.backToList')}
                </Button>
              )
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setCreatingWorkspaceView(true);
                  setWorkspaceCreateError(null);
                }}
                className="h-8 shrink-0 gap-1 rounded-lg px-2.5 text-xs text-primary"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                {t('form.newWorkspaceAction')}
              </Button>
            )}
          </div>

          {creatingWorkspaceView ? (
            <div className="space-y-3 p-4">
              {!useCustomWorkspacePath ? (
                <div className="space-y-1.5">
                  <label htmlFor="bot-new-workspace-name" className="block text-xs font-medium text-foreground">
                    {t('form.newWorkspaceNameLabel')}
                  </label>
                  <Input
                    id="bot-new-workspace-name"
                    value={newWorkspaceName}
                    onChange={(event) => setNewWorkspaceName(event.target.value)}
                    placeholder={t('form.newWorkspaceNamePlaceholder')}
                    disabled={creatingWorkspace}
                    autoFocus
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void handleCreateWorkspace();
                      }
                    }}
                  />
                  {loadingWorkspaceRoot ? (
                    <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t('form.loadingWorkspaceRoot')}
                    </p>
                  ) : workspaceRoot ? (
                    <p className="truncate text-[11px] text-muted-foreground">
                      {t('form.newWorkspaceRootHint', {
                        folder: newWorkspaceName.trim() || '...',
                      })}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label htmlFor="bot-new-workspace-path" className="block text-xs font-medium text-foreground">
                    {t('form.customWorkspacePathLabel')}
                  </label>
                  <Input
                    id="bot-new-workspace-path"
                    value={customWorkspacePath}
                    onChange={(event) => setCustomWorkspacePath(event.target.value)}
                    placeholder={workspaceRoot ? joinWorkspacePath(workspaceRoot, 'my-bot') : '/path/to/workspace'}
                    disabled={creatingWorkspace}
                    autoFocus
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void handleCreateWorkspace();
                      }
                    }}
                  />
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  setUseCustomWorkspacePath((current) => !current);
                  setWorkspaceCreateError(null);
                }}
                className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                {useCustomWorkspacePath
                  ? t('form.useSimpleWorkspaceName')
                  : t('form.useCustomWorkspacePath')}
              </button>

              {workspaceCreateError && (
                <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                  {workspaceCreateError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={creatingWorkspace}
                  onClick={() => {
                    if (allProjects.length > 0) {
                      setCreatingWorkspaceView(false);
                    } else {
                      setWorkspacePickerOpen(false);
                    }
                  }}
                >
                  {t('actions.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={creatingWorkspace}
                  onClick={() => void handleCreateWorkspace()}
                >
                  {creatingWorkspace ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      {t('actions.creatingWorkspace')}
                    </span>
                  ) : (
                    t('actions.createAndSelectWorkspace')
                  )}
                </Button>
              </div>
            </div>
          ) : (
            <Command filter={workspaceSearchFilter}>
              <CommandInput
                value={workspaceSearch}
                onValueChange={setWorkspaceSearch}
                placeholder={t('form.searchWorkspacesPlaceholder')}
              />
              <CommandList className="max-h-[320px]">
                <CommandEmpty>{t('form.noWorkspacesFound')}</CommandEmpty>
                <CommandGroup>
                  {allProjects.map((project) => {
                    const occupantName = occupiedByProjectPath.get(project.fullPath) ?? null;
                    const isOccupied = Boolean(occupantName);
                    const isSelected = project.fullPath === projectPath;
                    return (
                      <CommandItem
                        key={project.projectId}
                        value={project.displayName}
                        disabled={isOccupied}
                        onSelect={() => {
                          if (isOccupied) {
                            return;
                          }
                          setProjectPath(project.fullPath);
                          setWorkspacePickerOpen(false);
                        }}
                        className={cn(isOccupied && 'cursor-not-allowed opacity-55')}
                      >
                        <Folder className="mr-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{project.displayName}</span>
                        {occupantName ? (
                          <span className="ml-2 shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                            {t('form.workspaceBoundBadge', { name: occupantName })}
                          </span>
                        ) : isSelected ? (
                          <Check className="ml-auto h-4 w-4 shrink-0 text-primary" />
                        ) : null}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              </CommandList>
            </Command>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );

  return typeof document !== 'undefined'
    ? ReactDOM.createPortal(modalContent, document.body)
    : modalContent;
}
