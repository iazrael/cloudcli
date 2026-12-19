import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';
import { providerMcpService } from '@/modules/providers/index.js';
import { resolveStableNodeExecPath } from '@/shared/utils.js';

test('browser monitor list starts empty without agent sessions', async () => {
  const sessions = await browserUseService.listSessions();

  assert.deepEqual(sessions, []);
});

test('registerAgentMcp uses the stable Node executable path when the compiled MCP script exists', async () => {
  const addCalls: Array<{ command?: string; args?: string[] }> = [];
  const originalExistsSync = fs.existsSync;
  const existsMock = mock.method(fs, 'existsSync', (target: fs.PathLike) => {
    if (String(target).endsWith(`${path.sep}browser-use-mcp.js`)) {
      return true;
    }
    return originalExistsSync(target);
  });
  const addMock = mock.method(providerMcpService, 'addMcpServerToAllProviders', async (input: never) => {
    addCalls.push(input);
    return [];
  });

  try {
    const registration = await browserUseService.registerAgentMcp();
    assert.equal(registration.command, resolveStableNodeExecPath());
    assert.equal(addCalls.length, 1);
    assert.equal(addCalls[0].command, resolveStableNodeExecPath());
    assert.ok(addCalls[0].args?.[0]?.endsWith(`${path.sep}browser-use-mcp.js`));
  } finally {
    existsMock.mock.restore();
    addMock.mock.restore();
  }
});

test('syncAgentMcpIfNeeded reconciles only when enabled in settings and is idempotent', async () => {
  const initialSettings = await browserUseService.getSettings();

  try {
    // Disabled state
    await browserUseService.updateSettings({ enabled: false });
    const disabledResult = await browserUseService.syncAgentMcpIfNeeded();
    assert.deepEqual(disabledResult, { synced: false, reason: 'disabled' });

    // Enabled state
    await browserUseService.updateSettings({ enabled: true });
    const tokenBefore = browserUseService.getMcpToken();
    const enabledResult1 = await browserUseService.syncAgentMcpIfNeeded();
    assert.equal(enabledResult1.synced, true);
    assert.equal(enabledResult1.registration?.name, 'cloudcli-browser');
    assert.ok(Array.isArray(enabledResult1.registration?.results));

    // Idempotent secondary call
    const enabledResult2 = await browserUseService.syncAgentMcpIfNeeded();
    assert.equal(enabledResult2.synced, true);
    assert.equal(enabledResult2.registration?.name, 'cloudcli-browser');
    assert.equal(browserUseService.getMcpToken(), tokenBefore);
  } finally {
    await browserUseService.updateSettings(initialSettings);
  }
});
