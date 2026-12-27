import type { ProviderModelsDefinition } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

import { dedupeAntigravityVariantModels } from './antigravity-model-effort.js';

type Choice = { value: string; label: string };
type Selector = { id: string; current: string | null; choices: Choice[] };
type Rpc = (method: string, params: Record<string, string>) => Promise<unknown>;

// IDs are passed as structured RPC parameters, never shell fragments. Ignore
// corrupt/unbounded data instead of showing controls for invented values.
function valueOf(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 256 && value.trim() && !/[\x00-\x1f\x7f]/.test(value)
    ? value : null;
}

function readChoices(raw: unknown, key: 'value' | 'modelId'): Choice[] {
  const choices = new Map<string, Choice>();
  if (!Array.isArray(raw)) return [];
  // ACP select groups hold one flat list. No recursive walk of arbitrary JSON.
  const add = (item: unknown) => {
    const row = readObjectRecord(item);
    const value = valueOf(row?.[key]);
    if (value && !choices.has(value)) choices.set(value, { value, label: valueOf(row?.name) ?? value });
  };
  for (const entry of raw.slice(0, 256)) {
    const group = readObjectRecord(entry)?.options;
    if (Array.isArray(group)) {
      for (const item of group.slice(0, 256)) {
        add(item);
        if (choices.size >= 256) break;
      }
    } else add(entry);
    if (choices.size >= 256) break;
  }
  return [...choices.values()];
}

function readSelector(options: unknown[], id: string): Selector | null {
  for (const item of options) {
    const row = readObjectRecord(item);
    if (row?.id !== id || (row.type !== undefined && row.type !== 'select')) continue;
    const choices = readChoices(row.options, 'value');
    if (choices.length) return { id, current: valueOf(row.currentValue), choices };
  }
  return null;
}

/** Owned by one native session; the resident manager and runtime share its verified model/effort view. */
export class AntigravityAcpModelConfig {
  private legacy: Choice[];
  private legacyCurrent: string | null;
  private model: Selector | null = null;
  private thought: Selector | null = null;
  private hasAdvertisedLevels = false;

  constructor(payload: Record<string, unknown>) {
    const legacy = readObjectRecord(payload.models);
    this.legacy = readChoices(legacy?.availableModels, 'modelId');
    this.legacyCurrent = valueOf(legacy?.currentModelId);
    this.update(payload.configOptions);
  }

  /** ACP config_option_update and set_config_option results are full replacement lists. */
  update(options: unknown): void {
    if (!Array.isArray(options)) return;
    this.model = readSelector(options, 'model');
    this.thought = readSelector(options, 'thought_level');
    if (this.thought) this.hasAdvertisedLevels = true;
  }

  get currentModelId(): string | null { return this.model?.current ?? this.legacyCurrent; }

  /** Read-only session-specific catalog for the composer; absence preserves normal CLI discovery. */
  catalog(): ProviderModelsDefinition | null {
    const choices = this.model?.choices ?? this.legacy;
    if (!choices.length) return null;
    const current = this.currentModelId;
    const options = dedupeAntigravityVariantModels(choices);
    const selected = options.find(option => option.value === current || option.effort?.values.some(
      level => option.value + '-' + level.value === current,
    ));
    // Independent levels describe ONLY the current model. Other models expose
    // their levels after selection acknowledges a new option list.
    if (this.thought && selected && selected.value === current) {
      const thought = this.thought;
      selected.effort = {
        ...(thought.choices.some(row => row.value === thought.current) ? { default: thought.current! } : {}),
        values: thought.choices.map(row => ({ value: row.value, description: row.label })),
      };
    }
    return { OPTIONS: options, DEFAULT: selected?.value ?? options[0].value };
  }

  /** Apply only advertised values. A rejected or ambiguous write never becomes a successful selection. */
  async select(
    sessionId: string, request: Rpc, signal: AbortSignal,
    selection: { model?: string; base?: string; effort?: string; legacy?: string; legacyEffort?: string },
  ): Promise<boolean> {
    const before = this.currentModelId;
    const level = selection.effort === 'default' ? undefined : selection.effort;
    const legacyCandidates = [
      selection.legacy && selection.legacyEffort ? selection.legacy + '-' + selection.legacyEffort : null,
      selection.legacy, selection.model,
    ];
    const has = (rows: Choice[], id: string | null | undefined): id is string =>
      !!id && rows.some(row => row.value === id);
    const fallback = async (requireEncodedLevel = false): Promise<boolean> => {
      const candidates = requireEncodedLevel && level
        ? [...legacyCandidates.filter(id => id?.endsWith('-' + level)),
          ...[selection.base, selection.model, selection.legacy].filter(Boolean).map(id => id + '-' + level)]
        : legacyCandidates;
      const target = candidates.find(id => has(this.legacy, id));
      if (!target) return false;
      if (this.currentModelId !== target) {
        signal.throwIfAborted();
        const response = await request('session/set_model', { sessionId, modelId: target });
        // Hybrid agents can advertise independent levels but use the legacy
        // model RPC. Levels are scoped to the old model until freshly confirmed.
        if (!this.model) {
          this.thought = null;
          this.update(readObjectRecord(response)?.configOptions);
        }
        this.legacyCurrent = target;
      }
      return true;
    };
    const write = async (selector: Selector, id: string) => {
      signal.throwIfAborted();
      const response = await request('session/set_config_option', { sessionId, configId: selector.id, value: id });
      const options = readObjectRecord(response)?.configOptions;
      if (!Array.isArray(options)) {
        selector.current = null;
        throw new Error('Antigravity did not confirm its ' + selector.id + ' selection.');
      }
      this.update(options);
      const confirmed = selector.id === 'model' ? this.model : this.thought;
      if (confirmed?.current !== id) throw new Error('Antigravity did not confirm its ' + selector.id + ' selection.');
      if (selector.id === 'model') this.legacyCurrent = id;
    };
    if (this.model && selection.model && selection.model !== 'default') {
      const candidates = this.thought
        ? [selection.model, selection.base, ...legacyCandidates]
        : [...legacyCandidates, selection.model, selection.base];
      const target = candidates.find(id => has(this.model!.choices, id));
      if (!target) throw new Error('The selected model is not available in this Antigravity session.');
      if (target !== this.model.current) {
        try {
          await write(this.model, target);
        } catch (error) {
          // Some transitional engines advertise configOptions but implement only
          // set_model. Never retry a timeout, opaque error, or unconfirmed write.
          if (!(error instanceof Error && 'code' in error && error.code === -32601) || !await fallback(Boolean(this.thought && level))) throw error;
          this.model = null;
          this.thought = null;
          return before !== this.currentModelId;
        }
      }
    } else if (selection.model && !this.model) {
      // Old versions with no model advertisement keep their engine default.
      if (!await fallback() && this.thought && level && selection.model !== 'default'
        && selection.model !== this.legacyCurrent) {
        throw new Error('Cannot verify the model for this Antigravity effort selection.');
      }
    }
    if (level && this.thought) {
      if (!has(this.thought.choices, level)) throw new Error('The selected effort is not available for this Antigravity model.');
      if (level !== this.thought.current) {
        try {
          await write(this.thought, level);
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === -32601) || !await fallback(true)) throw error;
          this.model = null;
          this.thought = null;
        }
      }
    } else if (level && this.hasAdvertisedLevels && !this.currentModelId?.endsWith('-' + level)) {
      throw new Error('The new Antigravity model did not advertise the requested effort.');
    }
    return before !== this.currentModelId;
  }
}
