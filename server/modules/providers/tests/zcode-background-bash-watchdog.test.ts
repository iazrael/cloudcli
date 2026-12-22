/**
 * ZCode background Bash watchdog tests
 *
 * Pins the cancellation policy that rides the bash settle reconciler's tick:
 * the max-runtime and stall budgets over the engine's native
 * `cancelBackgroundWork` command, the once-with-one-retry cancel schedule,
 * and the 0-disables-a-rule escape hatch. Tasks use the real registry shape
 * (`BackgroundTaskSummary` fields) so a field rename on the shared type
 * surfaces here instead of silently filtering nothing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createZcodeBashWatchdog,
  type ZcodeBashWatchdogTask,
} from '@/modules/providers/list/zcode/zcode-background-bash-watchdog.js';

const T0 = 1_000_000_000;

type Harness = ReturnType<typeof createHarness>;

/** Restores the previous watchdog budget values after each test. */
const withWatchdogEnv = async (env: { maxRuntimeMs?: string; stallMs?: string }, run: () => Promise<void>): Promise<void> => {
  const previousMax = process.env.CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS;
  const previousStall = process.env.CLOUDCLI_ZCODE_BASH_STALL_MS;
  if (env.maxRuntimeMs === undefined) {
    delete process.env.CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS;
  } else {
    process.env.CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS = env.maxRuntimeMs;
  }
  if (env.stallMs === undefined) {
    delete process.env.CLOUDCLI_ZCODE_BASH_STALL_MS;
  } else {
    process.env.CLOUDCLI_ZCODE_BASH_STALL_MS = env.stallMs;
  }
  try {
    await run();
  } finally {
    if (previousMax === undefined) {
      delete process.env.CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS;
    } else {
      process.env.CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS = previousMax;
    }
    if (previousStall === undefined) {
      delete process.env.CLOUDCLI_ZCODE_BASH_STALL_MS;
    } else {
      process.env.CLOUDCLI_ZCODE_BASH_STALL_MS = previousStall;
    }
  }
};

function createHarness() {
  let now = T0;
  const outputs = new Map<string, string>();
  const cancels: Array<{ appSessionKey: string; engineSessionId: string; taskId: string; cause: string }> = [];
  const giveUps: Array<{ appSessionKey: string; taskId: string; cause: string }> = [];
  let pendingCancelError: string | null = null;
  let pendingProbeFailures = 0;

  const dog = createZcodeBashWatchdog({
    probe: async (_engineSessionId, taskId) => {
      if (pendingProbeFailures > 0) {
        pendingProbeFailures -= 1;
        return undefined;
      }
      return outputs.get(taskId) ?? '';
    },
    cancel: async ({ appSessionKey, engineSessionId, taskId, cause }) => {
      if (pendingCancelError !== null) {
        const message = pendingCancelError;
        pendingCancelError = null;
        return { ok: false, error: message };
      }
      cancels.push({ appSessionKey, engineSessionId, taskId, cause });
      return { ok: true };
    },
    onGiveUp: (appSessionKey, taskId, cause) => {
      giveUps.push({ appSessionKey, taskId, cause });
    },
    now: () => now,
  });

  return {
    cancels,
    giveUps,
    setOutput(taskId: string, output: string): void {
      outputs.set(taskId, output);
    },
    failNextCancel(error: string): void {
      pendingCancelError = error;
    },
    failNextProbe(): void {
      pendingProbeFailures += 1;
    },
    async evaluate(
      tasks: ZcodeBashWatchdogTask[],
      at?: number,
      appSessionKey = 'app_sess_1',
    ): Promise<void> {
      if (at !== undefined) {
        now = at;
      }
      await dog.evaluate(tasks, {
        appSessionKey,
        engineSessionId: `engine_${appSessionKey}`,
        writer: { send: () => {} },
      });
    },
    clearSession(appSessionKey: string): void {
      dog.clearSession(appSessionKey);
    },
  };
}

const taskAt = (startedAt: number, taskId = 'exec_4c7fae90-83d6-445b-a196-0b7b67aaa625'): ZcodeBashWatchdogTask => ({
  taskId,
  startedAt,
});

test('a task past the max-runtime budget is cancelled once and then waits for retirement', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '0' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    await h.evaluate([task], T0 + 3_600_000);
    assert.equal(h.cancels.length, 1);
    assert.deepEqual(h.cancels[0], {
      appSessionKey: 'app_sess_1',
      engineSessionId: 'engine_app_sess_1',
      taskId: task.taskId,
      cause: 'max-runtime',
    });

    // The cancel was accepted: further ticks must not re-cancel while the
    // registry still lists the task.
    await h.evaluate([task], T0 + 3_660_000);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.giveUps.length, 0);
  });
});

test('a task just under the max-runtime budget is left alone', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '0' }, async () => {
    const h = createHarness();
    await h.evaluate([taskAt(T0)], T0 + 3_599_999);
    assert.equal(h.cancels.length, 0);
  });
});

test('a silent task is cancelled once its output stalls past the budget', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '0', stallMs: '600000' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    // First sight only baselines the (empty) output.
    await h.evaluate([task], T0);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 599_999);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 600_000);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.cancels[0].cause, 'stall');
  });
});

test('output activity resets the stall clock instead of tripping it', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '0', stallMs: '600000' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    await h.evaluate([task], T0);
    h.setOutput(task.taskId, 'step 1 done');
    await h.evaluate([task], T0 + 300_000);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 310_000);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 910_000);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.cancels[0].cause, 'stall');
  });
});

test('a budget set to 0 disables its rule entirely', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '0', stallMs: '0' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);
    await h.evaluate([task], T0 + 10 * 3_600_000);
    assert.equal(h.cancels.length, 0);
  });
});

test('a failed cancel is retried after the window and then given up on', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '0' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    h.failNextCancel('ZCode cancelBackgroundWork failed: background work exec_x was not cancelled: unknown');
    await h.evaluate([task], T0 + 3_600_000);
    assert.equal(h.cancels.length, 0);
    assert.equal(h.giveUps.length, 0);

    // Inside the retry window: no second attempt yet.
    await h.evaluate([task], T0 + 3_660_000);
    assert.equal(h.cancels.length, 0);

    // Past the window: the one retry goes out and succeeds.
    await h.evaluate([task], T0 + 3_721_000);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.giveUps.length, 0);

    // Settled: later ticks stay quiet.
    await h.evaluate([task], T0 + 3_800_000);
    assert.equal(h.cancels.length, 1);
  });
});

test('a task surviving both cancels is given up on exactly once', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '0' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    h.failNextCancel('ZCode cancelBackgroundWork failed: engine unreachable');
    await h.evaluate([task], T0 + 3_600_000);
    h.failNextCancel('ZCode cancelBackgroundWork failed: engine unreachable');
    await h.evaluate([task], T0 + 3_721_000);
    assert.equal(h.giveUps.length, 1);
    assert.deepEqual(h.giveUps[0], { appSessionKey: 'app_sess_1', taskId: task.taskId, cause: 'max-runtime' });

    // Given-up tasks are left alone — no further cancel attempts.
    await h.evaluate([task], T0 + 4_000_000);
    assert.equal(h.giveUps.length, 1);
  });
});

test('a retired task prunes its state, so a re-launched task starts a fresh clock', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '0' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);
    await h.evaluate([task], T0 + 3_600_000);
    assert.equal(h.cancels.length, 1);

    // The card retires and the same id is never reused, but if one ever
    // reappeared young it must start a fresh clock, not inherit the old
    // verdict.
    await h.evaluate([], T0 + 3_600_001);
    await h.evaluate([taskAt(T0 + 3_600_002, task.taskId)], T0 + 3_600_002);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.giveUps.length, 0);
  });
});

test('a failed probe only delays the stall verdict; an empty output is a valid silent signature', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '0', stallMs: '600000' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    // The probe fails on the very first sight: no baseline, no verdict.
    h.failNextProbe();
    await h.evaluate([task], T0);
    assert.equal(h.cancels.length, 0);

    // The next successful probe starts the stall clock from that moment,
    // not from the task's registration — the failed round must not
    // retroactively count as silence.
    await h.evaluate([task], T0 + 590_000);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 1_000_000);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 1_189_999);
    assert.equal(h.cancels.length, 0);
    await h.evaluate([task], T0 + 1_190_000);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.cancels[0].cause, 'stall');
  });
});

test('both budgets enabled together: max-runtime wins and is reported as its own cause', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '600000' }, async () => {
    const h = createHarness();
    const task = taskAt(T0);

    // Baseline the silent output well before the age budget expires.
    await h.evaluate([task], T0);
    await h.evaluate([task], T0 + 3_600_000);
    assert.equal(h.cancels.length, 1);
    assert.equal(h.cancels[0].cause, 'max-runtime');
  });
});

test('decision state is scoped per session: another session’s ticks never reset the clock', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '0', stallMs: '600000' }, async () => {
    const h = createHarness();
    const taskA = taskAt(T0, 'exec_a1111111-1111-4111-8111-111111111111');
    const taskB = taskAt(T0, 'exec_b2222222-2222-4222-8222-222222222222');

    // Session A baselines a silent task.
    await h.evaluate([taskA], T0, 'app_sess_a');

    // Session B's ticks (its own noisy task) interleave and must not touch
    // A's baseline.
    await h.evaluate([taskB], T0 + 300_000, 'app_sess_b');
    await h.evaluate([taskB], T0 + 599_000, 'app_sess_b');

    // A's clock ran uninterrupted: the stall fires on schedule even though
    // B evaluated in between.
    await h.evaluate([taskA], T0 + 600_000, 'app_sess_a');
    assert.equal(h.cancels.length, 1);
    assert.equal(h.cancels[0].cause, 'stall');
    assert.equal(h.cancels[0].appSessionKey, 'app_sess_a');

    // B, whose task also sat silent since T0 but kept being pruned-in on its
    // own schedule, is judged by its own clock: baselined at T0+300s, still
    // short of its own stall window.
    assert.equal(h.giveUps.length, 0);
    await h.evaluate([taskB], T0 + 600_000, 'app_sess_b');
    assert.equal(h.cancels.length, 1);
    await h.evaluate([taskB], T0 + 900_000, 'app_sess_b');
    assert.equal(h.cancels.length, 2);
    assert.equal(h.cancels[1].appSessionKey, 'app_sess_b');
  });
});

test('clearSession drops settled task state for one session without affecting other sessions', async () => {
  await withWatchdogEnv({ maxRuntimeMs: '3600000', stallMs: '0' }, async () => {
    const h = createHarness();
    const taskA = taskAt(T0, 'exec_clear_a');
    const taskB = taskAt(T0, 'exec_clear_b');

    // Both sessions trigger cancelSettled on their task.
    await h.evaluate([taskA], T0 + 3_600_000, 'app_sess_a');
    await h.evaluate([taskB], T0 + 3_600_000, 'app_sess_b');
    assert.equal(h.cancels.length, 2);

    // Stopping the reconciler for session A clears A's map entries while leaving B intact.
    h.clearSession('app_sess_a');

    // Session B still suppresses duplicate cancel; a fresh evaluation for A's task id starts clean.
    await h.evaluate([taskB], T0 + 3_660_000, 'app_sess_b');
    assert.equal(h.cancels.length, 2);

    await h.evaluate([taskA], T0 + 3_660_000, 'app_sess_a');
    assert.equal(h.cancels.length, 3);
    assert.equal(h.cancels[2].appSessionKey, 'app_sess_a');
  });
});
