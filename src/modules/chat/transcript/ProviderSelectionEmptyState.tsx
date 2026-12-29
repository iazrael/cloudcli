import { isRetiredProvider } from '@shared/protocol/chatEvents';
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, Plus } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";

import type {
  ProjectSession,
  LLMProvider,
  ProviderModelActions,
  ProviderModelsDefinition,
} from "@/shared/types";
import type { ProviderAuthStatusMap } from "@/modules/provider-auth";
import LLMProviderLogo from "@/shared/ui/LLMProviderLogo";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  Card,
  Button,
  UnifiedModelPicker,
} from "@/shared/ui";
import ModelLibraryPanel from "@/modules/chat/modals/ModelLibraryPanel";
import { PROVIDER_FALLBACK_ORDER } from '@/shared/providerCatalogFallback';
import { getProviderDisplayName } from '@/shared/providerDisplay';
import { writeSelectedProvider } from '@/shared/selectedProvider';

const MOD_KEY =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

type ProviderSelectionEmptyStateProps = {
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (next: LLMProvider) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  providerAuthStatus?: ProviderAuthStatusMap;
  setInput: React.Dispatch<React.SetStateAction<string>>;
};

function getModelConfig(
  p: LLMProvider,
  catalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>,
): ProviderModelsDefinition {
  const entry = catalog[p];
  return entry ?? { OPTIONS: [], DEFAULT: "" };
}

export default function ProviderSelectionEmptyState({
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  providerAuthStatus,
}: ProviderSelectionEmptyStateProps) {
  const { t } = useTranslation("chat");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [modelLibraryOpen, setModelLibraryOpen] = useState(false);

  const installedProviders = useMemo<LLMProvider[]>(
    () => PROVIDER_FALLBACK_ORDER.filter((id) => {
      if (!providerAuthStatus) return true;
      return providerAuthStatus[id]?.installed !== false;
    }),
    [providerAuthStatus],
  );

  // Fall back to the first installed provider if the currently selected provider is not installed
  useEffect(() => {
    if (selectedSession || currentSessionId || isRetiredProvider(provider) || !providerAuthStatus || installedProviders.length === 0) return;
    const isCurrentInstalled = providerAuthStatus[provider]?.installed !== false;
    if (!isCurrentInstalled) {
      const fallbackProvider = installedProviders[0];
      setProvider(fallbackProvider);
      writeSelectedProvider(fallbackProvider);
    }
  }, [currentSessionId, selectedSession, provider, providerAuthStatus, installedProviders, setProvider]);

  const currentModel = providerModels[provider] ?? "";

  const currentModelLabel = useMemo(() => {
    const config = getModelConfig(provider, providerModelCatalog);
    const found = config.OPTIONS.find(
      (o: { value: string; label: string }) => o.value === currentModel,
    );
    return found?.label || currentModel;
  }, [provider, currentModel, providerModelCatalog]);

  const handleModelSelect = useCallback(
    (providerId: LLMProvider, modelValue: string) => {
      setProvider(providerId);
      writeSelectedProvider(providerId);
      setProviderModel(providerId, modelValue);
      setDialogOpen(false);
      setTimeout(() => textareaRef.current?.focus(), 100);
    },
    [setProvider, setProviderModel, textareaRef],
  );

  const openModelLibrary = () => {
    setDialogOpen(false);
    setModelLibraryOpen(true);
  };

  const closeModelLibrary = () => {
    setModelLibraryOpen(false);
    setDialogOpen(true);
  };

  if (!selectedSession && !currentSessionId) {
    return (
      <div className="flex min-h-0 flex-1 overflow-y-auto px-4">
        <div className="m-auto w-full max-w-[34.25rem] py-4">
          <div className="mb-8 text-center">
            <h2 className="text-lg font-semibold tracking-tight text-foreground sm:text-xl">
              {t("providerSelection.title")}
            </h2>
            <p className="mt-1 text-[13px] text-muted-foreground">
              {t("providerSelection.description")}
            </p>
          </div>

          <Card
            className="group mx-auto max-w-xs cursor-pointer border-border/60 transition-all duration-150 hover:border-border hover:shadow-md active:scale-[0.99]"
            role="button"
            tabIndex={0}
            onClick={() => setDialogOpen(true)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setDialogOpen(true);
              }
            }}
          >
            <div className="flex items-center gap-2 p-3">
              <LLMProviderLogo
                provider={provider}
                className="h-5 w-5 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1">
                  <span className="text-xs font-semibold text-foreground">
                    {getProviderDisplayName(provider)}
                  </span>
                  <span className="text-xs text-muted-foreground">·</span>
                  <span className="truncate text-xs text-foreground">
                    {currentModelLabel}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {t("providerSelection.clickToChange", {
                    defaultValue: "Click to change model",
                  })}
                </p>
              </div>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-y-0.5" />
            </div>
          </Card>

          <UnifiedModelPicker
            open={dialogOpen}
            onOpenChange={setDialogOpen}
            provider={provider}
            model={currentModel}
            providerModelCatalog={providerModelCatalog}
            providerAuthStatus={providerAuthStatus}
            loading={providerModelsLoading}
            onSelect={handleModelSelect}
            headerAction={(
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={openModelLibrary}
                className="h-8 shrink-0 rounded-lg px-2.5 text-xs"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("providerSelection.addModel", { defaultValue: "Add model" })}
              </Button>
            )}
          />

          <Dialog
            open={modelLibraryOpen}
            onOpenChange={(open) => {
              if (open) {
                setModelLibraryOpen(true);
              } else {
                closeModelLibrary();
              }
            }}
          >
            <DialogContent className="flex h-[min(90dvh,46rem)] w-[calc(100vw-1rem)] max-w-4xl flex-col overflow-hidden rounded-3xl p-4 sm:p-5">
              <DialogTitle>
                {t("providerSelection.manageModels", {
                  defaultValue: "Manage models",
                })}
              </DialogTitle>
              <ModelLibraryPanel
                initialProvider={provider}
                providerModelCatalog={providerModelCatalog}
                providerAuthStatus={providerAuthStatus}
                actions={providerModelActions}
                onDone={closeModelLibrary}
              />
            </DialogContent>
          </Dialog>

          <p className="mt-4 text-center text-sm text-muted-foreground/70">
            {
              {
                claude: t("providerSelection.readyPrompt.claude", {
                  model: providerModels.claude,
                }),
                cursor: t("retired.selection"),
                codex: t("providerSelection.readyPrompt.codex", {
                  model: providerModels.codex,
                }),
                opencode: t("providerSelection.readyPrompt.opencode", {
                  model: providerModels.opencode,
                  defaultValue: "Ready with OpenCode {{model}}",
                }),
                zcode: t("providerSelection.readyPrompt.zcode", {
                  model: providerModels.zcode,
                  defaultValue: "Ready with ZCode {{model}}",
                }),
                antigravity: t("providerSelection.readyPrompt.antigravity", {
                  model: providerModels.antigravity,
                  defaultValue: "Ready with Antigravity {{model}}",
                }),
              }[provider]
            }
          </p>

          <p className="mt-3 flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground/60">
            <Trans
              ns="chat"
              i18nKey="providerSelection.pressToSearch"
              values={{ shortcut: MOD_KEY === "⌘" ? "⌘K" : "Ctrl+K" }}
              components={{
                kbd: (
                  <kbd className="inline-flex items-center gap-0.5 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px]" />
                ),
              }}
            />
          </p>
        </div>
      </div>
    );
  }

  if (selectedSession) {
    return (
      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <div className="m-auto max-w-[34.25rem] px-6 py-4 text-center">
          <p className="mb-1.5 text-lg font-semibold text-foreground">
            {t("session.continue.title")}
          </p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t("session.continue.description")}
          </p>
        </div>
      </div>
    );
  }

  return null;
}
