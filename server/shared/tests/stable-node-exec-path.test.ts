import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { resolveStableNodeExecPath } from '@/shared/utils.js';

function existing(paths: string[]): (candidate: string) => boolean {
  const set = new Set(paths);
  return (candidate: string) => set.has(candidate);
}

test('resolves Homebrew Cellar node paths to the stable bin symlink first', () => {
  assert.equal(
    resolveStableNodeExecPath(
      '/opt/homebrew/Cellar/node/26.5.1/bin/node',
      existing(['/opt/homebrew/bin/node', '/opt/homebrew/opt/node/bin/node']),
    ),
    '/opt/homebrew/bin/node',
  );

  assert.equal(
    resolveStableNodeExecPath(
      '/usr/local/Cellar/node/22.14.0/bin/node',
      existing(['/usr/local/bin/node']),
    ),
    '/usr/local/bin/node',
  );

  assert.equal(
    resolveStableNodeExecPath(
      '/home/linuxbrew/.linuxbrew/Cellar/node/22.14.0/bin/node',
      existing(['/home/linuxbrew/.linuxbrew/bin/node']),
    ),
    '/home/linuxbrew/.linuxbrew/bin/node',
  );
});

test('falls back to Homebrew opt/node symlink when bin/node is absent', () => {
  assert.equal(
    resolveStableNodeExecPath(
      '/opt/homebrew/Cellar/node/26.5.1/bin/node',
      existing(['/opt/homebrew/opt/node/bin/node']),
    ),
    '/opt/homebrew/opt/node/bin/node',
  );
});

test('keeps versioned Homebrew formulas scoped to opt/<formula> without drifting to bin/node', () => {
  assert.equal(
    resolveStableNodeExecPath(
      '/opt/homebrew/Cellar/node@22/22.14.0/bin/node',
      existing(['/opt/homebrew/bin/node', '/opt/homebrew/opt/node@22/bin/node']),
    ),
    '/opt/homebrew/opt/node@22/bin/node',
  );

  assert.equal(
    resolveStableNodeExecPath(
      '/opt/homebrew/Cellar/node@22/22.14.0/bin/node',
      existing(['/opt/homebrew/bin/node']),
    ),
    '/opt/homebrew/Cellar/node@22/22.14.0/bin/node',
  );
});

test('resolves Volta image node paths to the Volta shim', () => {
  assert.equal(
    resolveStableNodeExecPath(
      '/Users/alice/.volta/tools/image/node/22.14.0/bin/node',
      existing(['/Users/alice/.volta/bin/node']),
    ),
    '/Users/alice/.volta/bin/node',
  );
});

test('returns original execPath when no stable candidate exists or path is already stable', () => {
  assert.equal(
    resolveStableNodeExecPath('/opt/homebrew/Cellar/node/26.5.1/bin/node', existing([])),
    '/opt/homebrew/Cellar/node/26.5.1/bin/node',
  );
  assert.equal(
    resolveStableNodeExecPath('/usr/bin/node', existing(['/usr/bin/node'])),
    '/usr/bin/node',
  );
  assert.equal(
    resolveStableNodeExecPath('C:\\Program Files\\nodejs\\node.exe', existing([])),
    'C:\\Program Files\\nodejs\\node.exe',
  );
});

test('default call returns an existing executable path on this host', () => {
  const resolved = resolveStableNodeExecPath();
  assert.ok(resolved.length > 0);
  assert.equal(fs.existsSync(resolved), true);
  if (/\/Cellar\/node\/[^/]+\/bin\/node$/.test(process.execPath)) {
    assert.ok(!resolved.includes('/Cellar/'), `Expected non-Cellar path, got ${resolved}`);
  }
});
