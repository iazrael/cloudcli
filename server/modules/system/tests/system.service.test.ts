import assert from 'node:assert/strict';
import test from 'node:test';

import { SYSTEM_UPDATE_DISABLED } from '../system.service.js';

test('old clients receive a readable failure without an install command', () => {
  assert.equal(SYSTEM_UPDATE_DISABLED.success, false);
  assert.match(SYSTEM_UPDATE_DISABLED.error, /server/);
  assert.doesNotMatch(SYSTEM_UPDATE_DISABLED.error, /npm|git pull/);
});
