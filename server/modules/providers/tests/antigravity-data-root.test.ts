import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { getAntigravityAcpDataRoot, getAntigravityDataRoot } from '@/modules/providers/list/antigravity/antigravity-data-root.js';

/** Sets CLOUDCLI_ANTIGRAVITY_DATA_DIR for one test, restoring it after. */
function withDataDirOverride(override: string | undefined, run: () => void): void {
  const previous = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  try {
    if (override === undefined) {
      delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
    } else {
      process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = override;
    }
    run();
  } finally {
    if (previous === undefined) {
      delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
    } else {
      process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = previous;
    }
  }
}

test('the retired ACP root stays at the historical home path without an override', () => {
  withDataDirOverride(undefined, () => {
    assert.equal(
      getAntigravityAcpDataRoot(),
      path.join(os.homedir(), '.gemini', 'cloudcli-acp'),
    );
  });
});

test('the retired ACP root follows the data dir override like the primary root', () => {
  withDataDirOverride('/tmp/agy-override-root', () => {
    assert.equal(getAntigravityDataRoot(), '/tmp/agy-override-root');
    assert.equal(getAntigravityAcpDataRoot(), path.join('/tmp/agy-override-root', 'cloudcli-acp'));
  });
});
