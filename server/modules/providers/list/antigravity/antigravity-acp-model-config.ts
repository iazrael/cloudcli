import type { ProviderModelsDefinition } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

import type { AntigravityAcpClient } from './antigravity-acp-client.js';

type Choice = { value: string; label: string };
type Selector = { id: string; current: string | null; choices: Choice[] };
// IDs are passed as structured RPC parameters, never shell fragments. Ignore
// corrupt/unbounded data instead of showing controls for invented values.
function valueOf(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 256 && value.trim() && !/[\x00-\x1f\x7f]/.test(value)
    ? value : null;
}

function readChoices(raw: unknown): Choice[] {
  const choices = new Map<string, Choice>();
  if (!Array.isArray(raw)) return [];
  // ACP select groups hold one flat list. No recursive walk of arbitrary JSON.
  const add = (item: unknown) => {
    const row = readObjectRecord(item);
    const value = valueOf(row?.value);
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
    const choices = readChoices(row.options)
      .filter(choice => id !== 'thought_level' || choice.value.length <= 32);
    if (choices.length) return { id, current: valueOf(row.currentValue), choices };
  }
  return null;
}

/** One native session's selectors, shared by the resident manager, catalog probe and disposable forks. */
export class AntigravityAcpModelConfig {
  private model: Selector | null = null;
  private thought: Selector | null = null;

  constructor(payload: Record<string, unknown>) {
    this.update(payload.configOptions);
  }

  /** Install at the response boundary. Each owning client runs just one native session. */
  observe(client: AntigravityAcpClient, sessionId: string): void {
    client.onNotification(({ method, params }) => {
      const frame = readObjectRecord(params);
      if (method !== 'session/update' || frame?.sessionId !== sessionId) return;
      const update = readObjectRecord(frame.update);
      if (update?.sessionUpdate === 'config_option_update') this.update(update.configOptions);
    });
  }

  /** Both notifications and receipts replace the entire advertised selection. */
  update(options: unknown): void {
    const rows = Array.isArray(options) ? options : [];
    this.model = readSelector(rows, 'model');
    this.thought = readSelector(rows, 'thought_level');
  }

  catalog(): ProviderModelsDefinition | null {
    const model = this.model;
    if (!model || !model.choices.some(row => row.value === model.current)) return null;
    const thought = this.thought;
    return {
      DEFAULT: model.current!,
      OPTIONS: model.choices.map(row => {
        if (row.value !== model.current || !thought) return { ...row };
        return {
          ...row,
          effort: {
            ...(thought.choices.some(item => item.value === thought.current) ? { default: thought.current! } : {}),
            values: thought.choices.map(item => ({ value: item.value, description: item.label })),
          },
        };
      }),
    };
  }

  /** Verify both the synchronous receipt and the latest wire state before writing the user's prompt. */
  async select(client: Pick<AntigravityAcpClient, 'request'>, sessionId: string, model?: string, effort?: string, signal?: AbortSignal) {
    const before = this.model?.current;
    const target = model && model !== 'default' ? model : before;
    const level = effort === 'default' ? undefined : effort;
    const verify = (expectedLevel?: string) => {
      if (this.model?.current !== target || (target && !this.model?.choices.some(row => row.value === target))
        || (expectedLevel && (this.thought?.current !== expectedLevel
          || !this.thought.choices.some(row => row.value === expectedLevel)))) {
        throw new Error('Antigravity did not confirm the requested model or effort. Refresh the selection and retry.');
      }
    };
    const write = async (selector: Selector | null, value: string) => {
      if (!selector?.choices.some(choice => choice.value === value)) {
        throw new Error('The requested Antigravity model or effort is unavailable in this session.');
      }
      if (selector.current === value) return;
      signal?.throwIfAborted();
      await client.request('session/set_config_option', { sessionId, configId: selector.id, value }, undefined, result => {
        this.update(readObjectRecord(result)?.configOptions);
        verify(selector.id === 'thought_level' ? value : undefined);
      });
      verify(selector.id === 'thought_level' ? value : undefined);
    };
    if (!this.model && ((model && model !== 'default') || level)) throw new Error('Antigravity did not advertise model configuration. Update agy.');
    if (!target && this.model) throw new Error('Antigravity did not confirm its active model.');
    if (target) await write(this.model, target);
    verify();
    if (level) await write(this.thought, level);
    verify(level);
    return { changed: before !== target, verifyBeforePrompt: () => verify(level) };
  }
}
