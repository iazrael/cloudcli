import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { probeCliVersion, runCliVersionProbe } from '@/shared/utils.js';

// Test the live probe, independently of the retained legacy installation-status factory. Auth
// status freshness and engine-path caching are intentionally separate.
test('version availability is re-read after an externally updated CLI, not cached forever', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-cli-installation-'));
  const script = path.join(dir, 'version.cjs');
  try {
    await writeFile(script, "console.log('fixture 1.0.0')");
    assert.deepEqual(await probeCliVersion(process.execPath, [script]), {
      installed: true, exitCode: 0, version: '1.0.0',
    });
    await writeFile(script, "console.log('fixture 2.0.0')");
    assert.deepEqual(await probeCliVersion(process.execPath, [script]), {
      installed: true, exitCode: 0, version: '2.0.0',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('nonzero version exit is a reachable CLI with unknown version', async () => {
  assert.deepEqual(await probeCliVersion(process.execPath, ['-e', 'process.exit(3)']), {
    installed: true, exitCode: 3, version: null,
  });
});

test('a missing executable and subsequent repeated error are reported without throwing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-cli-not-installed-'));
  try {
    const command = path.join(dir, 'missing.exe');
    const absent = { installed: false, exitCode: null, version: null };
    assert.deepEqual(await probeCliVersion(command), absent);
    assert.deepEqual(await probeCliVersion(command), absent);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a bounded slow child reports timeout, then a repeated probe sees a corrected executable', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-cli-hung-'));
  const script = path.join(dir, 'version.cjs');
  try {
    await writeFile(script, 'setInterval(()=>{},1000)');
    const timedOut = await runCliVersionProbe(process.execPath, [script], 100);
    assert.equal(timedOut.failed, true);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.status, null);
    await writeFile(script, "console.log('fixture 2.0.0')");
    const recovered = await runCliVersionProbe(process.execPath, [script], 5000);
    assert.equal(recovered.failed, false);
    assert.equal(recovered.timedOut, false);
    assert.equal(recovered.status, 0);
    assert.equal(recovered.stdout.trim(), 'fixture 2.0.0');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
