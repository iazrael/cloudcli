/**
 * Watchdog cancelling leaked background Bash tasks.
 *
 * Two budgets, both env-tunable, both 0-disableable:
 * - max runtime: a task older than CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS
 *   (default 1h) is cancelled no matter how chatty it is;
 * - stall: a task whose engine-reported output has not changed for
 *   CLOUDCLI_ZCODE_BASH_STALL_MS (default 10min) is cancelled even when
 *   young — the silent `until curl …; do sleep 5; done` leak shape.
 *
 * Cancellation itself goes through the engine's native `v4/command
 * cancelBackgroundWork` (workId ≡ the registry's `exec_*` taskId): the
 * engine kills the task's process group (SIGTERM→SIGKILL) and the adapter
 * retires the strip card locally, since the engine injects no
 * `<task-notification>` settlement the normal retirement paths key on. The
 * initial cancel is retried once after the retry window; a task that
 * survives both attempts is handed to `onGiveUp` once and then left alone.
 *
 * The watchdog has no timer of its own — the bash settle reconciler's
 * per-session tick drives `evaluate` while cards are outstanding. Decision
 * state is scoped per app session: each session's tick may run at its own
 * pace, so one session's evaluation must never read or prune another's.
 */

import type { ProviderRuntimeWriter, ZcodeBashWatchdogCause } from '@/shared/types.js';

/**
 * A task as the registry tracks it: the fields the watchdog decides on.
 * Consumed by `zcode-runtime.provider.ts` and `zcode-background-bash-watchdog.test.ts`.
 */
export type ZcodeBashWatchdogTask = {
  taskId: string;
  startedAt: number;
};

/** Everything the cancel implementation needs to settle one task. */
type ZcodeBashWatchdogCancelContext = {
  appSessionKey: string;
  engineSessionId: string;
  taskId: string;
  cause: ZcodeBashWatchdogCause;
  /** The reconciler tick's writer; the settled card is retired through it. */
  writer: ProviderRuntimeWriter;
};

type ZcodeBashWatchdogDeps = {
  /**
   * Reads the engine's current output tail for one task. An empty string is
   * a valid (silent) signature; `undefined` means the probe failed this
   * round and only delays the stall verdict.
   */
  probe: (engineSessionId: string, taskId: string) => Promise<string | undefined>;
  /** Cancels one task; `ok` includes the benign already-terminal rejection. */
  cancel: (ctx: ZcodeBashWatchdogCancelContext) => Promise<{ ok: boolean; error?: string }>;
  /** Called once when a task survived the initial cancel and the retry. */
  onGiveUp: (appSessionKey: string, taskId: string, cause: ZcodeBashWatchdogCause) => void;
  now?: () => number;
  logger?: { warn(message: string): void };
};

const DEFAULT_BASH_WATCHDOG_MAX_RUNTIME_MS = 3_600_000;
const DEFAULT_BASH_WATCHDOG_STALL_MS = 600_000;
/** Silence between the initial cancel and its single retry. */
const BASH_WATCHDOG_RETRY_DELAY_MS = 120_000;

/**
 * Parses one watchdog budget: positive ms honoured as-is, `0` disables the
 * rule, anything else falls back to the default. Re-read on every call so a
 * deployment can flip budgets without code changes (same style as
 * `resolveSilenceTimeoutMs` in zcode-run-lifecycle).
 */
function resolveWatchdogBudgetMs(raw: string | undefined, fallbackMs: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallbackMs;
  }
  return parsed;
}

function resolveZcodeBashWatchdogMaxRuntimeMs(): number {
  return resolveWatchdogBudgetMs(process.env.CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS, DEFAULT_BASH_WATCHDOG_MAX_RUNTIME_MS);
}

function resolveZcodeBashWatchdogStallMs(): number {
  return resolveWatchdogBudgetMs(process.env.CLOUDCLI_ZCODE_BASH_STALL_MS, DEFAULT_BASH_WATCHDOG_STALL_MS);
}

type ZcodeBashWatchdogTaskState = {
  /** Last engine output tail seen for the task; baseline set on first probe. */
  outputSignature?: string;
  /** When the output signature last changed (or was first baselined). */
  outputChangedAt: number;
  cancelRequestedAt?: number;
  cancelAttempts: number;
  /** The engine accepted a cancel; hold further triggers until retirement. */
  cancelSettled?: boolean;
  gaveUp?: boolean;
};

/**
 * Creates the watchdog policy used by the ZCode runtime provider (and its
 * tests). One instance serves every session: decision state is keyed and
 * pruned per app session inside `evaluate`.
 */
export function createZcodeBashWatchdog(deps: ZcodeBashWatchdogDeps) {
  /** Decision state, keyed `${appSessionKey}:${taskId}` so sessions never leak into each other. */
  const states = new Map<string, ZcodeBashWatchdogTaskState>();

  /**
   * One evaluation pass over a session's outstanding local Bash tasks.
   * Idempotent per tick: baselines are taken on first sight, an accepted
   * cancel parks the task until the registry retires it, and only this
   * session's states are pruned (other sessions run on their own ticks).
   */
  async function evaluate(
    tasks: readonly ZcodeBashWatchdogTask[],
    ctx: { appSessionKey: string; engineSessionId: string; writer: ProviderRuntimeWriter },
  ): Promise<void> {
    const now = deps.now?.() ?? Date.now();
    const maxRuntimeMs = resolveZcodeBashWatchdogMaxRuntimeMs();
    const stallMs = resolveZcodeBashWatchdogStallMs();
    if (maxRuntimeMs === 0 && stallMs === 0) {
      return;
    }

    const sessionPrefix = `${ctx.appSessionKey}:`;
    const seen = new Set(tasks.map((task) => `${sessionPrefix}${task.taskId}`));
    for (const stateKey of states.keys()) {
      if (stateKey.startsWith(sessionPrefix) && !seen.has(stateKey)) {
        states.delete(stateKey);
      }
    }

    for (const task of tasks) {
      const stateKey = `${sessionPrefix}${task.taskId}`;
      let state = states.get(stateKey);
      if (!state) {
        state = { outputChangedAt: now, cancelAttempts: 0 };
        states.set(stateKey, state);
      }
      if (state.cancelSettled || state.gaveUp) {
        continue;
      }

      let cause: ZcodeBashWatchdogCause | undefined;
      if (maxRuntimeMs > 0 && now - task.startedAt >= maxRuntimeMs) {
        cause = 'max-runtime';
      } else if (stallMs > 0) {
        const output = await deps.probe(ctx.engineSessionId, task.taskId);
        if (output === undefined) {
          continue;
        }
        if (state.outputSignature === undefined) {
          state.outputSignature = output;
          state.outputChangedAt = now;
        } else if (output !== state.outputSignature) {
          state.outputSignature = output;
          state.outputChangedAt = now;
        } else if (now - state.outputChangedAt >= stallMs) {
          cause = 'stall';
        }
      }
      if (!cause) {
        continue;
      }

      if (state.cancelAttempts >= 2) {
        continue;
      }
      if (state.cancelAttempts === 1) {
        if (now - (state.cancelRequestedAt ?? 0) < BASH_WATCHDOG_RETRY_DELAY_MS) {
          continue;
        }
        deps.logger?.warn(
          `[ZCode] background Bash ${task.taskId} still outstanding after the first watchdog cancel; retrying`,
        );
      }
      state.cancelAttempts += 1;
      state.cancelRequestedAt = now;
      const result = await deps.cancel({
        appSessionKey: ctx.appSessionKey,
        engineSessionId: ctx.engineSessionId,
        taskId: task.taskId,
        cause,
        writer: ctx.writer,
      });
      if (result.ok) {
        state.cancelSettled = true;
        continue;
      }
      if (state.cancelAttempts >= 2) {
        state.gaveUp = true;
        deps.onGiveUp(ctx.appSessionKey, task.taskId, cause);
      }
    }
  }

  /** Drops every per-task decision for one session once its reconciler stops. */
  function clearSession(appSessionKey: string): void {
    const sessionPrefix = `${appSessionKey}:`;
    for (const stateKey of states.keys()) {
      if (stateKey.startsWith(sessionPrefix)) {
        states.delete(stateKey);
      }
    }
  }

  /** Drops every per-task decision; used by tests and runtime shutdown. */
  function reset(): void {
    states.clear();
  }

  return { evaluate, clearSession, reset };
}
