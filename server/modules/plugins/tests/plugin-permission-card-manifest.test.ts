import assert from 'node:assert/strict';
import test from 'node:test';

import { validateManifest } from '../plugin-registry.service.js';

const baseManifest = {
  name: 'antigravity-approval-notes',
  displayName: 'Antigravity Approval Notes',
  entry: 'dist/index.js',
  type: 'module',
  slot: 'permission-card',
};

test('validateManifest accepts slot "permission-card" and valid permissionCardProviders', () => {
  assert.deepEqual(
    validateManifest({ ...baseManifest, permissionCardProviders: ['antigravity'] }),
    { valid: true },
  );
  assert.deepEqual(
    validateManifest({ ...baseManifest, permissionCardProviders: ['*'] }),
    { valid: true },
  );
  assert.deepEqual(validateManifest(baseManifest), { valid: true });
});

test('validateManifest rejects invalid permissionCardProviders values', () => {
  const invalidEntries = [
    validateManifest({ ...baseManifest, permissionCardProviders: 'antigravity' }),
    validateManifest({ ...baseManifest, permissionCardProviders: ['../evil'] }),
    validateManifest({ ...baseManifest, permissionCardProviders: ['UPPERCASE'] }),
    validateManifest({ ...baseManifest, permissionCardProviders: Array.from({ length: 21 }, (_, i) => `p${i}`) }),
  ];
  for (const result of invalidEntries) {
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /permissionCardProviders/);
  }
});
