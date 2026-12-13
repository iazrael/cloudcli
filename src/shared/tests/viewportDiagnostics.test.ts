import assert from 'node:assert/strict';

import { afterEach, beforeEach, test } from 'vitest';

import {
  readViewportDiagnostics,
  recordViewportSample,
  resetViewportDiagnostics,
} from '@/shared/diagnostics/viewportDiagnostics';

beforeEach(() => {
  resetViewportDiagnostics();
});

afterEach(() => {
  resetViewportDiagnostics();
  document.body.innerHTML = '';
  document.documentElement.style.removeProperty('--keyboard-height');
  document.documentElement.style.removeProperty('--visual-viewport-top');
  document.documentElement.style.removeProperty('--visual-viewport-height');
  delete document.documentElement.dataset.keyboardOpen;
});

test('records geometry, CSS variables, probes and element roles without leaking textarea text', () => {
  const shell = document.createElement('div');
  shell.dataset.workspaceShell = 'true';
  const textarea = document.createElement('textarea');
  textarea.dataset.slot = 'prompt-input-textarea';
  textarea.value = 'SECRET_DRAFT_CONTENT_SHOULD_NEVER_APPEAR';
  shell.appendChild(textarea);
  document.body.appendChild(shell);
  textarea.focus();

  document.documentElement.style.setProperty('--keyboard-height', '340px');
  document.documentElement.style.setProperty('--visual-viewport-top', '110px');
  document.documentElement.style.setProperty('--visual-viewport-height', '500px');
  document.documentElement.dataset.keyboardOpen = 'true';

  const sample = recordViewportSample('focusin');
  assert.ok(sample);
  assert.equal(sample.trigger, 'focusin');
  assert.equal(sample.env.keyboardOpenAttr, true);
  assert.equal(sample.env.activeElement, 'TEXTAREA[prompt-input-textarea]');
  assert.equal(sample.cssVars.keyboardHeight, '340px');
  assert.equal(sample.cssVars.visualViewportTop, '110px');
  assert.equal(sample.cssVars.visualViewportHeight, '500px');
  assert.ok(sample.elements.shell);
  assert.ok(sample.elements.textarea);
  assert.ok(sample.viewport.probes.fixedInset0);

  const serialized = JSON.stringify(readViewportDiagnostics());
  assert.equal(serialized.includes('SECRET_DRAFT_CONTENT'), false);
});

test('caps the trace ring buffer and clears cleanly on reset', () => {
  for (let i = 0; i < 150; i += 1) {
    recordViewportSample(`tick-${i}`);
  }
  const trace = readViewportDiagnostics();
  assert.equal(trace.length, 120);
  assert.equal(trace[0].trigger, 'tick-30');
  assert.equal(trace[trace.length - 1].trigger, 'tick-149');

  resetViewportDiagnostics();
  assert.equal(readViewportDiagnostics().length, 0);
});
