import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  getAntigravityAcpDataRoot,
  getAntigravityBrainRoots,
  getAntigravityCliDataDirArgs,
  getAntigravityDataRoot,
  getAntigravityTranscriptCandidates,
} from '@/modules/providers/list/antigravity/antigravity-data-root.js';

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

test('CLI data dir flags are empty by default and map CLOUDCLI_ANTIGRAVITY_DATA_DIR when set', () => {
  withDataDirOverride(undefined, () => {
    assert.deepEqual(getAntigravityCliDataDirArgs(), []);
  });
  withDataDirOverride('/tmp/dev-sandbox/engines/antigravity/antigravity-cli', () => {
    assert.deepEqual(getAntigravityCliDataDirArgs(), [
      '--gemini-dir',
      '/tmp/dev-sandbox/engines/antigravity',
      '--app-data-dir',
      'antigravity-cli',
    ]);
  });
});

test('brain roots and transcript candidates stay inside the override tree when isolated', () => {
  const legacyHomeBrain = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  withDataDirOverride(undefined, () => {
    assert.ok(getAntigravityBrainRoots().includes(legacyHomeBrain));
  });
  withDataDirOverride('/tmp/agy-isolated-root', () => {
    assert.equal(getAntigravityBrainRoots().includes(legacyHomeBrain), false);
    assert.equal(
      getAntigravityTranscriptCandidates('conv-1').some((candidate) => candidate.startsWith(legacyHomeBrain)),
      false,
    );
  });
});
