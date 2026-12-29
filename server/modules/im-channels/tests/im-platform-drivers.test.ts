/**
 * Unit tests for `im-platform-registry.service.ts` driver contracts and a static
 * guard ensuring generic IM services remain free of hardcoded platform branches.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getImPlatformDriver,
  listImPlatformDrivers,
  listImPlatformsWithCapability,
} from '../im-platform-registry.service.js';

const MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('platform registry registers Slack and Weixin drivers with complete capability declarations', () => {
  const drivers = listImPlatformDrivers();
  assert.deepEqual(
    drivers.map((d) => d.platform).sort(),
    ['slack', 'weixin'],
  );

  const slack = getImPlatformDriver('slack');
  assert.ok(slack);
  assert.deepEqual(slack.capabilities, {
    reactions: true,
    streamingPreview: true,
    progressOnBarrier: false,
    typingIndicator: false,
    finalReplyChunking: 'dispatcher',
    ingressDebounce: 'inbox',
    inboundBackpressure: 'notify_queue_full',
    uncertainOnMidSendCrash: false,
    releaseSdkLockOnStartup: false,
    reportsConnectedAsync: false,
    accessPolicy: 'installation_owner_only',
    identityManagement: 'manual',
    uploadScopeName: 'files:write',
  });

  const weixin = getImPlatformDriver('weixin');
  assert.ok(weixin);
  assert.deepEqual(weixin.capabilities, {
    reactions: false,
    streamingPreview: false,
    progressOnBarrier: true,
    typingIndicator: true,
    finalReplyChunking: 'transport',
    ingressDebounce: 'transport',
    inboundBackpressure: 'throw_to_retry',
    uncertainOnMidSendCrash: true,
    releaseSdkLockOnStartup: true,
    reportsConnectedAsync: true,
    accessPolicy: 'installation_owner_only',
    identityManagement: 'verified_login_only',
  });

  assert.deepEqual(listImPlatformsWithCapability('releaseSdkLockOnStartup'), ['weixin']);
  assert.deepEqual(listImPlatformsWithCapability('uncertainOnMidSendCrash'), ['weixin']);
});

test('generic IM services contain zero hardcoded Slack or Weixin platform branches', () => {
  const genericFiles = [
    'im-connection-manager.service.ts',
    'im-connection.service.ts',
    'im-conversation-router.service.ts',
    'im-database.service.ts',
    'im-dispatcher.service.ts',
    'im-mcp.service.ts',
    'index.ts',
  ];

  const forbiddenBranch = /\bplatform\s*(?:===|!==|==|!=)\s*['"](?:slack|weixin)['"]|WHERE\s+platform\s*=\s*['"](?:slack|weixin)['"]/i;
  for (const filename of genericFiles) {
    const source = fs.readFileSync(path.join(MODULE_DIR, filename), 'utf8');
    const match = source.match(forbiddenBranch);
    assert.equal(
      match,
      null,
      `Found hardcoded platform branch "${match?.[0]}" in generic service ${filename}; use ImPlatformDriver / ImPlatformCapabilities instead.`,
    );
  }

  // Strict zero-platform-leakage guard on core generic services.
  const strictlyNeutralServices = [
    'im-connection-manager.service.ts',
    'im-connection.service.ts',
    'im-conversation-router.service.ts',
    'im-dispatcher.service.ts',
    'im-mcp.service.ts',
  ];
  const forbiddenLeak = /\b(?:slack|weixin|wechat)\b|wx-(?:in|out|pending)/i;
  for (const filename of strictlyNeutralServices) {
    const source = fs.readFileSync(path.join(MODULE_DIR, filename), 'utf8');
    const match = source.match(forbiddenLeak);
    assert.equal(
      match,
      null,
      `Found platform-specific leakage "${match?.[0]}" in generic service ${filename}.`,
    );
  }
});
