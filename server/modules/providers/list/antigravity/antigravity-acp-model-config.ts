import type { ProviderModelsDefinition } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

import { dedupeAntigravityVariantModels } from './antigravity-model-effort.js';

type Choice = { value: string; label: string };
type Selector = { id: string; current: string | null; choices: Choice[] };
/** onSuccess applies the result synchronously at the wire response boundary. */
type Rpc = (method: string, params: Record<string, string>, onSuccess: (result: unknown) => void) => Promise<unknown>;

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
    const choices = readChoices(row.options, 'value')
      .filter(choice => id !== 'thought_level' || choice.value.length <= 32);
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
  ): Promise<{ changed: boolean; verifyBeforePrompt: () => void }> {
    const before = this.currentModelId;
    const level = selection.effort === 'default' ? undefined : selection.effort;
    const modelRequested = !!selection.model && selection.model !== 'default';
    let verifiedModel = false;
    let verifiedIndependentEffort = false;
    let verifiedEncodedEffort = false;
    const selectionResult = () => {
      // Snapshot only dimensions actually confirmed by advertised capabilities.
      // Unadvertised legacy defaults retain their existing best-effort behavior.
      const expectedModel = verifiedModel || verifiedIndependentEffort || verifiedEncodedEffort
        ? this.currentModelId : null;
      const mustHaveModelSelector = expectedModel !== null && this.model?.current === expectedModel;
      const expectedIndependentEffort = verifiedIndependentEffort ? level : undefined;
      const expectedEncodedEffort = verifiedEncodedEffort ? level : undefined;
      return {
        changed: before !== this.currentModelId,
        verifyBeforePrompt: () => {
          const liveModel = this.model ? this.model.current : this.legacyCurrent;
          if (expectedModel !== null && (liveModel !== expectedModel || (mustHaveModelSelector && !this.model))) {
            throw new Error('Antigravity changed its selected model before sending the prompt. Retry with the current options.');
          }
          if ((expectedIndependentEffort && this.thought?.current !== expectedIndependentEffort)
            || (expectedEncodedEffort && this.thought && this.thought.current !== expectedEncodedEffort)) {
            throw new Error('Antigravity changed its selected effort before sending the prompt. Retry with the current options.');
          }
        },
      };
    };
    const legacyCandidates = [
      selection.legacy && selection.legacyEffort ? selection.legacy + '-' + selection.legacyEffort : null,
      selection.legacy, selection.model,
    ];
    const has = (rows: Choice[], id: string | null | undefined): id is string =>
      !!id && rows.some(row => row.value === id);
    const fallback = async (requireEncodedLevel = false, downgrade = false): Promise<boolean> => {
      const candidates = requireEncodedLevel && level
        ? [...legacyCandidates.filter(id => id?.endsWith('-' + level)),
          ...[selection.base, selection.model, selection.legacy].filter(Boolean).map(id => id + '-' + level)]
        : legacyCandidates;
      const target = candidates.find(id => has(this.legacy, id));
      if (!target) return false;
      if (this.currentModelId !== target) {
        signal.throwIfAborted();
        await request('session/set_model', { sessionId, modelId: target }, (response) => {
          // Hybrid agents can advertise independent levels but use the legacy
          // model RPC. Levels are scoped to the old model until freshly confirmed.
          // Apply the ack now, never over a later config_option_update notification.
          if (downgrade) this.model = null;
          this.thought = null;
          this.legacyCurrent = target;
          this.update(readObjectRecord(response)?.configOptions);
        });
        // A new authoritative update can supersede even a successful write.
        // If a separate effort selector describes an encoded legacy model, its
        // current model and level together may still confirm that target.
        const equivalent = !!level && target.endsWith('-' + level)
          && this.model?.current === target.slice(0, -(level.length + 1))
          && this.thought?.current === level;
        if (this.currentModelId !== target && !equivalent) throw new Error('Antigravity changed its model after acknowledging the selection.');
      }
      if (modelRequested) verifiedModel = true;
      if (level && target.endsWith('-' + level)) {
        verifiedEncodedEffort = true;
        if (this.thought?.current === level) verifiedIndependentEffort = true;
      }
      return true;
    };
    const write = async (selector: Selector, id: string) => {
      signal.throwIfAborted();
      const modelForEffort = selector.id === 'thought_level' ? this.currentModelId : null;
      const stillSameModel = () => selector.id !== 'thought_level' || this.currentModelId === modelForEffort;
      await request('session/set_config_option', { sessionId, configId: selector.id, value: id }, (response) => {
        const options = readObjectRecord(response)?.configOptions;
        if (!Array.isArray(options)) {
          const current = selector.id === 'model' ? this.model : this.thought;
          if (current) current.current = null;
          throw new Error('Antigravity did not confirm its ' + selector.id + ' selection.');
        }
        this.update(options);
        const confirmed = selector.id === 'model' ? this.model : this.thought;
        if (confirmed?.current !== id || !stillSameModel()) throw new Error('Antigravity did not confirm its ' + selector.id + ' selection for the selected model.');
        if (selector.id === 'model') this.legacyCurrent = id;
      });
      const latest = selector.id === 'model' ? this.model : this.thought;
      if (latest?.current !== id || !stillSameModel()) throw new Error('Antigravity changed its ' + selector.id + ' or model after acknowledging the selection.');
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
          if (!(error instanceof Error && 'code' in error && error.code === -32601) || !await fallback(Boolean(this.thought && level), true)) throw error;
          return selectionResult();
        }
      }
      verifiedModel = true;
      if (!this.thought && level && target.endsWith('-' + level)) verifiedEncodedEffort = true;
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
          if (!(error instanceof Error && 'code' in error && error.code === -32601) || !await fallback(true, true)) throw error;
        }
      }
      // Fallback may instead have confirmed an encoded legacy effort.
      if (this.thought?.current === level) verifiedIndependentEffort = true;
    } else if (level && this.hasAdvertisedLevels && !this.currentModelId?.endsWith('-' + level)) {
      throw new Error('The new Antigravity model did not advertise the requested effort.');
    }
    if (!this.thought && level && this.currentModelId?.endsWith('-' + level)
      && has(this.model?.choices ?? this.legacy, this.currentModelId)) {
      verifiedEncodedEffort = true;
    }
    return selectionResult();
  }
}
