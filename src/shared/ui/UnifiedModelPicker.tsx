import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import type { LLMProvider, ProviderModelOption, ProviderModelsDefinition } from '@/shared/types';
import { Badge } from '@/shared/ui/Badge';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/shared/ui/Command';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui/Dialog';
import { LLMProviderLogo } from '@/shared/ui/LLMProviderLogo';

const PROVIDER_VENDOR_NAMES: Record<LLMProvider, string> = {
  claude: 'Anthropic',
  cursor: 'Cursor',
  codex: 'OpenAI',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
};

const STORAGE_KEY = 'model-groups-collapsed';

function readCollapsed(): string[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    const parsed = stored ? JSON.parse(stored) : [];
    return Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

// Require every whitespace-separated search token to appear as a literal
// substring so searching "chatgpt" never matches unrelated models via fuzzy scoring.
function modelSearchFilter(value: string, search: string): number {
  const haystack = value.toLowerCase();
  const tokens = search.toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.every((token) => haystack.includes(token)) ? 1 : 0;
}

type ModelGroup = {
  key: string;
  provider: LLMProvider;
  name: string;
  models: ProviderModelOption[];
};

type ProviderInstallMap = Partial<Record<LLMProvider, { installed?: boolean }>>;

type UnifiedModelPickerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Currently active provider. */
  provider: LLMProvider;
  /** Currently selected model id (empty string means provider default). */
  model: string;
  /** Model catalogs keyed by provider. */
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  /** Optional subset of providers to show (defaults to all providers in canonical order). */
  allowedProviders?: readonly LLMProvider[];
  /** Optional install status map; uninstalled providers are hidden when supplied. */
  providerAuthStatus?: ProviderInstallMap;
  /** True while model catalogs are still loading. */
  loading?: boolean;
  /** Invoked when the user selects a provider + model pair. */
  onSelect: (provider: LLMProvider, model: string) => void;
  /** Optional right-aligned action in the dialog header (e.g. "+ Add model" in chat). */
  headerAction?: ReactNode;
  /** Optional accessible dialog title override. */
  dialogTitle?: string;
  /** Raise the portal above a containing modal when needed. */
  wrapperClassName?: string;
};

/**
 * Shared multi-provider searchable model picker dialog with collapsible vendor branches.
 *
 * Used by `ProviderSelectionEmptyState` (chat module), `BotFormModal` (bots module),
 * and `BotConsolidationSettingsSection` (settings module).
 */
export function UnifiedModelPicker({
  open,
  onOpenChange,
  provider,
  model,
  providerModelCatalog,
  allowedProviders,
  providerAuthStatus,
  loading = false,
  onSelect,
  headerAction,
  dialogTitle = 'Model Selector',
  wrapperClassName,
}: UnifiedModelPickerProps) {
  const { t } = useTranslation('chat');

  // Controlled search query inside the picker; cleared whenever the dialog closes.
  const [modelSearch, setModelSearch] = useState('');
  // Persisted collapsed provider group keys so the user's preferred branches stay folded.
  const [collapsedKeys, setCollapsedKeys] = useState<string[]>(readCollapsed);

  const collapsed = useMemo(() => new Set(collapsedKeys), [collapsedKeys]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setModelSearch('');
    }
  }, [onOpenChange]);

  const toggleGroup = useCallback((key: string) => {
    setCollapsedKeys((previous) => (
      previous.includes(key)
        ? previous.filter((entry) => entry !== key)
        : [...previous, key]
    ));
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(collapsedKeys));
    } catch {
      // Ignoring storage quota errors keeps the picker usable in private browsing.
    }
  }, [collapsedKeys]);

  const orderedProviders = useMemo<LLMProvider[]>(() => {
    const allowedSet = allowedProviders ? new Set<LLMProvider>(allowedProviders) : null;
    return PROVIDER_FALLBACK_ORDER.filter((id) => {
      if (allowedSet && !allowedSet.has(id)) {
        return false;
      }
      if (providerAuthStatus && providerAuthStatus[id]?.installed === false) {
        return false;
      }
      return true;
    });
  }, [allowedProviders, providerAuthStatus]);

  const groups = useMemo<ModelGroup[]>(
    () => orderedProviders.map((id) => ({
      key: id,
      provider: id,
      name: PROVIDER_VENDOR_NAMES[id],
      models: providerModelCatalog[id]?.OPTIONS ?? [],
    })),
    [orderedProviders, providerModelCatalog],
  );

  const customOnlyGroupNames = useMemo(
    () => orderedProviders
      .filter((id) => {
        const catalog = providerModelCatalog[id];
        return catalog?.CUSTOM_MODELS_ONLY === true && catalog.OPTIONS.some((option) => option.isCustom);
      })
      .map((id) => PROVIDER_VENDOR_NAMES[id]),
    [orderedProviders, providerModelCatalog],
  );

  const searching = modelSearch.trim().length > 0;
  const loadingLabel = t('providerSelection.loadingModels', { defaultValue: 'Loading models…' });

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent wrapperClassName={wrapperClassName} className="max-w-md overflow-hidden p-0">
        <DialogTitle>{dialogTitle}</DialogTitle>
        <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3">
          <div>
            <p className="text-sm font-semibold text-foreground">
              {t('providerSelection.chooseModel', {
                defaultValue: 'Choose a model',
              })}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {customOnlyGroupNames.length > 0
                ? t('providerSelection.chooseModelDescriptionCustomOnly', {
                    providers: customOnlyGroupNames,
                  })
                : t('providerSelection.chooseModelDescription', {
                    defaultValue: 'Built-in and custom models in one list',
                  })}
            </p>
          </div>
          {headerAction}
        </div>
        <Command filter={modelSearchFilter}>
          <CommandInput
            value={modelSearch}
            onValueChange={setModelSearch}
            placeholder={t('providerSelection.searchModels', {
              defaultValue: 'Search models...',
            })}
          />
          <CommandList className="max-h-[350px]">
            <CommandEmpty>
              {t('providerSelection.noModelsFound', {
                defaultValue: 'No models found.',
              })}
            </CommandEmpty>
            {groups.map((group, index) => {
              const isCollapsed = collapsed.has(group.key) && !searching;
              return (
                <CommandGroup
                  key={group.key}
                  className={
                    index > 0
                      ? 'border-t border-border/40 [&_[cmdk-group-heading]]:mt-1 [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider'
                      : '[&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider'
                  }
                  heading={(
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.key)}
                      className="flex w-full items-center gap-1.5 text-left hover:text-foreground"
                      aria-expanded={!isCollapsed}
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3 w-3 shrink-0" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0" />
                      )}
                      <LLMProviderLogo provider={group.provider} className="h-3.5 w-3.5 shrink-0" />
                      {group.name}
                      <span className="ml-auto text-[10px] font-normal normal-case tracking-normal text-muted-foreground">
                        {group.models.length}
                      </span>
                    </button>
                  )}
                >
                  {group.models.length === 0 && loading ? (
                    <CommandItem disabled className="ml-4 border-l border-border/40 pl-4 text-muted-foreground">
                      {loadingLabel}
                    </CommandItem>
                  ) : null}

                  {isCollapsed && group.models.length > 0 ? (
                    <CommandItem
                      value={`${group.name} show`}
                      onSelect={() => toggleGroup(group.key)}
                      className="ml-4 border-l border-border/40 pl-4 text-[11px] text-muted-foreground"
                    >
                      {group.models.length} hidden — click to show
                    </CommandItem>
                  ) : null}

                  {!isCollapsed && group.models.map((item) => {
                    const isSelected = provider === group.provider && model === item.value;
                    return (
                      <CommandItem
                        key={`${group.key}-${item.value}`}
                        value={`${group.name} ${item.label} ${item.description || ''}`}
                        onSelect={() => {
                          onSelect(group.provider, item.value);
                          handleOpenChange(false);
                        }}
                        className="ml-4 border-l border-border/40 pl-4"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate">{item.label}</span>
                            {item.isCustom && (
                              <Badge className="h-4 shrink-0 rounded-full px-1.5 text-[8px]">Custom</Badge>
                            )}
                          </div>
                          {item.label !== item.value && (
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {item.value}
                            </div>
                          )}
                        </div>
                        {isSelected && <Check className="ml-auto h-4 w-4 shrink-0 text-primary" />}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              );
            })}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
