import { BOT_COORDINATOR_PROVIDERS } from '@/shared/constants';
import { PROVIDER_FALLBACK_CATALOG } from '@/shared/providerCatalogFallback';
import type { BotCoordinatorProvider, LLMProvider, ProviderModelsDefinition } from '@/shared/types';
import { findCatalogModelOption } from '@/shared/utils';

type Catalog = Partial<Record<LLMProvider, ProviderModelsDefinition>>;
const coordinators = new Set<string>(BOT_COORDINATOR_PROVIDERS);

export function coordinatorOr(provider: LLMProvider, fallback: BotCoordinatorProvider): BotCoordinatorProvider {
  return coordinators.has(provider) ? provider as BotCoordinatorProvider : fallback;
}

/** Local override, server model default, built-in default, then caller's translated placeholder. */
export function coordinatorModelDisplay(catalog: Catalog, provider: BotCoordinatorProvider, model: string, placeholder: () => string) {
  const entry = catalog[provider];
  const effectiveId = model.trim() || entry?.DEFAULT || PROVIDER_FALLBACK_CATALOG[provider]?.defaultModel || '';
  const option = findCatalogModelOption(entry?.OPTIONS ?? [], effectiveId);
  return { effectiveId, option, label: option?.label || effectiveId || placeholder() };
}

/** Preserve explicit model effort only if the selected model advertises that choice. */
export function selectCoordinatorModel(
  catalog: Catalog, nextProvider: LLMProvider, model: string, fallback: BotCoordinatorProvider, currentEffort: string,
) {
  const provider = coordinatorOr(nextProvider, fallback);
  const option = findCatalogModelOption(catalog[provider]?.OPTIONS ?? [], model);
  const effort = option?.effort?.values?.some(({ value }) => value === currentEffort) ? currentEffort : '';
  return { provider, model, effort };
}
