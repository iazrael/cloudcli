/**
 * ZCode Engine Turn Presence Tests
 *
 * Drives the observer with the notification shapes the engine sends on
 * `session/event` — no engine process. The sequences mirror the real fault the
 * registry exists for: a turn whose run ended while the engine kept working,
 * a report turn a background task's notification woke, and a preempted turn's
 * terminal event arriving after its successor started.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clearZCodeEngineTurns,
  listZCodeEngineTurns,
  observeZCodeEngineTurn,
} from '../list/zcode/zcode-engine-turns.js';
import { SESSION_LOST_METHOD } from '../list/zcode/zcode-codec.js';

const SESSION = 'sess_engine_turn_1';

// The registry sweeps turns whose last event is older than two hours of real
// time, so fixtures are stamped relative to now — a fixed date would make the
// whole file go red a couple of hours after it was written.
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

const sessionEvent = (
  type: string,
  options: { turnId?: string; timestamp?: string; payload?: Record<string, unknown> } = {},
): Record<string, unknown> => ({
  jsonrpc: '2.0',
  method: 'session/event',
  params: {
    type,
    sessionId: SESSION,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    // The engine's envelope field; `readZCodeSessionEvent` folds it into the
    // event's ISO timestamp.
    timestamp: options.timestamp ?? new Date('2026-11-23T13:44:34.000Z').toISOString(),
    payload: options.payload ?? {},
  },
});

test('a turn the engine starts on its own is listed with its own start time', () => {
  clearZCodeEngineTurns();

  const startedAt = Date.now() - 5 * 60_000;
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_1',
    timestamp: new Date(startedAt).toISOString(),
    payload: { backgroundSource: 'subagent', turnNumber: 4 },
  }));

  assert.deepEqual(listZCodeEngineTurns(), [{
    engineSessionId: SESSION,
    startedAt,
  }]);
});

test('the turn disappears from the list once the engine reports its terminal event', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_1', timestamp: minutesAgo(1) }));
  assert.equal(listZCodeEngineTurns().length, 1);

  observeZCodeEngineTurn(sessionEvent('turn.completed', { turnId: 'turn_1' }));
  assert.deepEqual(listZCodeEngineTurns(), []);

  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_2', timestamp: minutesAgo(1) }));
  assert.equal(listZCodeEngineTurns().length, 1);
  observeZCodeEngineTurn(sessionEvent('turn.failed', { turnId: 'turn_2' }));
  assert.deepEqual(listZCodeEngineTurns(), []);
});

test('a cancelled turn closes the entry in both engine generations', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_1', timestamp: minutesAgo(1) }));
  assert.equal(listZCodeEngineTurns().length, 1);

  // Legacy engine generation emits the flat `turn_cancelled` type.
  observeZCodeEngineTurn(sessionEvent('turn_cancelled', { turnId: 'turn_1' }));
  assert.deepEqual(listZCodeEngineTurns(), []);

  // Renamed engine generation sends the dotted type through the alias table.
  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_2', timestamp: minutesAgo(1) }));
  assert.equal(listZCodeEngineTurns().length, 1);
  observeZCodeEngineTurn(sessionEvent('turn.cancelled', { turnId: 'turn_2' }));
  assert.deepEqual(listZCodeEngineTurns(), []);
});

test('a repeated turn.started for the same turn keeps the original clock', () => {
  clearZCodeEngineTurns();
  const original = Date.now() - 10 * 60_000;
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_1',
    timestamp: new Date(original).toISOString(),
  }));
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_1',
    timestamp: new Date(original + 5 * 60_000).toISOString(),
  }));

  assert.deepEqual(listZCodeEngineTurns(), [{
    engineSessionId: SESSION,
    startedAt: original,
  }]);
});

test('a preempted turn\'s late terminal event does not close the turn that replaced it', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_engine_own',
    timestamp: minutesAgo(2),
  }));
  // The prompt preempts the engine's own turn and starts this one.
  const replacementStartedAt = Date.now() - 60_000;
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_prompt',
    timestamp: new Date(replacementStartedAt).toISOString(),
  }));

  observeZCodeEngineTurn(sessionEvent('turn.completed', { turnId: 'turn_engine_own' }));

  assert.deepEqual(listZCodeEngineTurns(), [{
    engineSessionId: SESSION,
    startedAt: replacementStartedAt,
  }]);
});

test('losing the engine session drops its turn', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_1', timestamp: minutesAgo(1) }));
  assert.equal(listZCodeEngineTurns().length, 1);

  observeZCodeEngineTurn({
    method: SESSION_LOST_METHOD,
    params: { sessionId: SESSION, code: 1, signal: null, stderrTail: '' },
  });

  assert.deepEqual(listZCodeEngineTurns(), []);
});

test('an engine crash with no session named drops every turn', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_1', timestamp: minutesAgo(1) }));
  observeZCodeEngineTurn({
    ...sessionEvent('turn.started', { turnId: 'turn_2', timestamp: minutesAgo(1) }),
    params: { type: 'turn.started', sessionId: 'sess_engine_turn_2', turnId: 'turn_2', timestamp: minutesAgo(1), payload: {} },
  });
  assert.equal(listZCodeEngineTurns().length, 2);

  observeZCodeEngineTurn({
    method: SESSION_LOST_METHOD,
    params: { sessionId: null, code: 1, signal: null, stderrTail: '' },
  });

  assert.deepEqual(listZCodeEngineTurns(), []);
});

test('a closed session drops its turn', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', { turnId: 'turn_1' }));

  observeZCodeEngineTurn(sessionEvent('session.closed'));

  assert.deepEqual(listZCodeEngineTurns(), []);
});

test('a turn with no engine event for two hours is dropped', () => {
  clearZCodeEngineTurns();
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_1',
    timestamp: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  }));

  assert.deepEqual(listZCodeEngineTurns(), [], 'a missed terminal event must not mark the session busy for ever');
});

test('an event on the session keeps a long-running turn alive', () => {
  clearZCodeEngineTurns();
  // Read the clock once: computing the expected start from a second
  // Date.now() was off by one whenever a millisecond ticked in between.
  const startedAt = Date.now() - 3 * 60 * 60 * 1000;
  observeZCodeEngineTurn(sessionEvent('turn.started', {
    turnId: 'turn_1',
    timestamp: new Date(startedAt).toISOString(),
  }));
  // A tool call's progress or a streamed delta: silence is what expires a turn,
  // not its age.
  observeZCodeEngineTurn(sessionEvent('tool.updated', {
    turnId: 'turn_1',
    timestamp: new Date(Date.now() - 60 * 1000).toISOString(),
  }));

  assert.deepEqual(listZCodeEngineTurns(), [{
    engineSessionId: SESSION,
    startedAt,
  }]);
});
